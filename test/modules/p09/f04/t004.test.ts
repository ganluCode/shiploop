import { createSqliteAtomicCommandStore } from '../../../../packages/core/src/adapters/sqlite/atomic-commands.js';
import * as executionAccess from '../../../../packages/core/src/adapters/sqlite/execution-store.js';
import * as factAdapter from '../../../../packages/core/src/ports/run-verification-poc/fact-adapter.js';
import type { SqliteStorageSession } from '../../../../packages/core/src/adapters/sqlite/session.js';
import type { AtomicCommandStore, CommandTransaction } from '../../../../packages/core/src/ports/atomic-commands.js';
import type { CommandReceipt } from '../../../../packages/core/src/ports/commands.js';
import { createCommandService } from '../../../../packages/core/src/application/command-service.js';
import { createLocalOwnerPrincipal } from '../../../../packages/core/src/ports/authorization.js';
import { randomUUID } from 'node:crypto';
import { guardRunPause } from '../../../../packages/core/src/ports/run-verification-poc/fact-adapter.js';
import type { ExecutionPauseResult } from '../../../../packages/core/src/ports/execution-store.js';
import { describe, expect, it, vi } from 'vitest';
import { assertModelTransition, type TransitionFacts } from '../../../../packages/core/src/ports/run-verification-poc/transaction-guard.js';
import type { FactIdentity } from '../../../../packages/core/src/ports/run-verification-poc/contract.js';

const identity: FactIdentity = { projectId: 'p', featureId: 'f', batchId: 'b', runId: 'r', runRevision: 1,
  attemptId: 'a', executionVersion: 1, owner: 'owner', hostInstanceId: 'host', verificationBatchId: null,
  verificationRevision: null, codeDigest: null, policyDigest: null, environmentDigest: null, evidenceRefs: ['evidence'] };
const facts = (): TransitionFacts => ({ identity: structuredClone(identity), run: { phase: 'persisted', run: { id: 'r', status: 'running' }, stop: null } });
const decision = { kind: 'allowed', source: 'running', target: 'pausing', next: { kind: 'request-pause' } } as const;

describe('transaction-local model consistency', () => {
  it('re-reads after a prepare barrier and rejects drift before the primitive', async () => {
    const prepared = facts();
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const current = facts();
    const primitive = vi.fn();
    const commit = (async () => { await barrier; assertModelTransition(prepared.identity, () => current, 'run', 'pausing', () => decision); primitive(); })();
    current.identity = { ...current.identity, runRevision: 2 };
    release();
    await expect(commit).rejects.toMatchObject({ details: { reason: 'model_facts_conflict' } });
    expect(primitive).not.toHaveBeenCalled();
  });
  it.each(['owner', 'hostInstanceId', 'executionVersion', 'verificationBatchId', 'verificationRevision', 'projectId', 'featureId', 'batchId', 'attemptId'] as const)('rejects stale %s', field => {
    const current = facts();
    Object.assign(current.identity, { [field]: typeof identity[field] === 'number' ? 2 : 'different' });
    expect(() => assertModelTransition(identity, () => current, 'run', 'pausing', () => decision)).toThrow();
  });
  it('rejects unknown facts, mismatched source/target, refusal and model errors', () => {
    for (const decide of [() => ({ ...decision, source: 'paused' as const }), () => ({ ...decision, target: 'running' as const }),
      () => ({ kind: 'rejected', reason: 'gate_not_confirmed', next: { kind: 'none' } } as const), () => { throw new Error('model fault'); }]) {
      expect(() => assertModelTransition(identity, facts, 'run', 'pausing', decide)).toThrow();
    }
    const unknown = facts(); unknown.run = { phase: 'persisted', run: { id: 'r', status: 'unknown' } };
    expect(() => assertModelTransition(identity, () => unknown, 'run', 'pausing', () => decision)).toThrow();
  });
  it.each([true, false])('preserves primitive failure/rollback and publishes nothing (fault=%s)', fault => {
    const input = { projectId: 'p', targetKind: 'run', targetId: 'r', expectedRevision: 1 } as const;
    let persisted = { status: 'running', revision: 1, events: 0, budget: 3, resources: 1 };
    const before = { ...persisted }; const wake = vi.fn();
    const transact = (body: () => unknown) => { try { return body(); } catch (error) { persisted = { ...before }; throw error; } };
    const primitive = () => {
      persisted = { ...persisted, status: 'pausing', revision: 2, events: 1 };
      if (fault) throw new Error('primitive fault');
      return { changed: true, status: 'paused', revision: 2 } as ExecutionPauseResult;
    };
    expect(() => { transact(() => guardRunPause(input, { read: facts }, primitive, 100)); wake(); }).toThrow();
    expect(persisted).toEqual(before); expect(wake).not.toHaveBeenCalled();
  });
  it('uses the original primitive once after matching current facts; stale revision never reaches it', () => {
    const input = { projectId: 'p', targetKind: 'run', targetId: 'r', expectedRevision: 1 } as const;
    const primitive = vi.fn(() => ({ changed: true, status: 'pausing', revision: 2 }) as ExecutionPauseResult);
    guardRunPause(input, { read: facts }, primitive, 100);
    expect(primitive).toHaveBeenCalledOnce();
    expect(() => guardRunPause({ ...input, expectedRevision: 2 }, { read: facts }, primitive, 100)).toThrow();
    expect(primitive).toHaveBeenCalledOnce();
  });
  it('real command service deduplicates before model/primitive and still enforces authorization', async () => {
    let saved: CommandReceipt | undefined;
    const primitive = vi.fn(() => ({ changed: true, status: 'pausing', revision: 2, outcome: 'pausing', targetKind: 'run', targetId: 'r', eventId: 'e' }) as ExecutionPauseResult);
    const runId = randomUUID();
    const read = vi.fn(() => { const current = facts(); current.identity = { ...current.identity, runId };
      current.run = { phase: 'persisted', run: { id: runId, status: 'running' } }; return current; });
    const methods = { findReceipt: () => saved, getProject: () => ({}), getExecutionRun: () => ({ revision: 1 }),
      saveReceipt: (receipt: CommandReceipt) => { saved = receipt; },
      requestExecutionPause: (input: Parameters<typeof guardRunPause>[0]) => guardRunPause(input, { read }, primitive, 100) };
    const transaction = new Proxy({} as CommandTransaction, { get: (_target, key) => {
      if (Object.hasOwn(methods, key)) return Reflect.get(methods, key);
      throw new Error(`Unexpected transaction primitive: ${String(key)}`);
    } });
    const store: AtomicCommandStore = { findReceipt: () => saved, getPlanningContextByCandidate: () => null,
      getExecutionStopOperation: () => undefined, getGlobalSettingsOrNull: () => null,
      transact: (_operation, submit) => submit(transaction) };
    const service = createCommandService({ atomicStore: store, nowUtcMs: () => 100 });
    const owner = createLocalOwnerPrincipal();
    const envelope = { schemaVersion: 5, commandId: randomUUID(), issuedAt: new Date(100).toISOString(),
      operation: 'execution.pause', scope: { kind: 'project', projectId: 'p' }, expectedRevision: 1,
      payload: { runId, batchId: null } };
    expect(await service.submit(owner, envelope)).toMatchObject({ status: 'completed' });
    const calls = read.mock.calls.length;
    expect(await service.submit(owner, envelope)).toMatchObject({ status: 'completed', replayed: true });
    await expect(service.submit(owner, { ...envelope, expectedRevision: 2 })).rejects.toMatchObject({ code: 'conflict' });
    await expect(service.submit({ ...owner, capabilities: new Set() }, envelope)).rejects.toMatchObject({ code: 'forbidden' });
    expect(primitive).toHaveBeenCalledOnce(); expect(read).toHaveBeenCalledTimes(calls);
  });
  it.each([true, false])('real atomic registration retains transaction ownership (model=%s)', enabled => {
    const db = { inTransaction: false, prepare: (sql: string) => {
      if (!sql.includes('pragma_table_info')) throw new Error(`Unexpected SQL in registration test: ${sql}`);
      return { get: () => ({ n: 1 }) };
    } };
    const session = new Proxy({} as SqliteStorageSession, { get: (_target, key) => {
      if (key === 'database') return db;
      if (key === 'isOpen') return () => true;
      if (key === 'transactWrite') return (_operation: string, body: () => unknown) => {
        db.inTransaction = true; try { return body(); } finally { db.inTransaction = false; }
      };
      throw new Error(`Unexpected session access: ${String(key)}`);
    } });
    const primitive = vi.fn(() => ({ status: 'paused', revision: 2, changed: true }) as ExecutionPauseResult);
    const original = executionAccess.createSqliteExecutionAccess;
    const accessSpy = vi.spyOn(executionAccess, 'createSqliteExecutionAccess').mockImplementation((...args) => ({
      ...original(...args), requestExecutionPauseInTransaction: primitive,
    }));
    const modelSpy = vi.spyOn(factAdapter, 'guardRunPause').mockImplementation((input, _reader, write) => {
      expect(db.inTransaction).toBe(true); return write(input);
    });
    try {
      const store = createSqliteAtomicCommandStore(session, {}, { runPause: enabled });
      const input = { projectId: 'p', targetKind: 'run', targetId: 'r', expectedRevision: 1 } as const;
      let escaped: CommandTransaction | undefined;
      store.transact('execution.pause', tx => { escaped = tx; return tx.requestExecutionPause(input); });
      expect(primitive).toHaveBeenCalledOnce(); expect(modelSpy).toHaveBeenCalledTimes(enabled ? 1 : 0);
      expect(() => escaped!.requestExecutionPause(input)).toThrow('命令事务上下文已失效');
    } finally { accessSpy.mockRestore(); modelSpy.mockRestore(); }
  });
  it('adapts bounded stored identities and rejects cross-project/version evidence', () => {
    const run = { projectId: 'p', featureId: 'f', batchId: 'b', id: 'r', revision: 1, status: 'running' } as const;
    const attempt = { projectId: 'p', featureId: 'f', runId: 'r', taskId: 't', id: 'a', executionVersion: 1,
      owner: 'owner', hostInstanceId: 'host', inputRef: 'input', diagnosticRef: 'diagnostic' };
    const batch = { projectId: 'p', featureId: 'f', runId: 'r', taskId: 't', attemptId: 'a', id: 'v', executionVersion: 1,
      revision: 3, codeDigest: 'code', policyDigest: 'policy' };
    const adapted = factAdapter.adaptTransitionFacts(run, attempt, batch);
    expect(adapted.identity).toMatchObject({ verificationBatchId: 'v', verificationRevision: 3,
      executionVersion: 1, owner: 'owner', hostInstanceId: 'host', evidenceRefs: ['input', 'diagnostic'] });
    expect(adapted.run.stop).toBeUndefined();
    expect(() => factAdapter.adaptTransitionFacts(run, { ...attempt, projectId: 'other' }, batch)).toThrow();
    expect(() => factAdapter.adaptTransitionFacts(run, attempt, { ...batch, executionVersion: 2 })).toThrow();
    expect(() => factAdapter.adaptTransitionFacts(run, null, batch)).toThrow();
  });
  it('no active Attempt completes pause through the model boundary; unknown facts never call the primitive', () => {
    const current = facts(); current.identity = { ...current.identity, attemptId: null, owner: null, hostInstanceId: null, executionVersion: null };
    const primitive = vi.fn(() => ({ changed: true, status: 'paused', revision: 2 }) as ExecutionPauseResult);
    const input = { projectId: 'p', targetKind: 'run', targetId: 'r', expectedRevision: 1 } as const;
    expect(guardRunPause(input, { read: () => current }, primitive, 100).status).toBe('paused');
    current.run = { phase: 'persisted', run: { id: 'r', status: 'unknown' } };
    expect(() => guardRunPause(input, { read: () => current }, primitive, 100)).toThrow();
    expect(primitive).toHaveBeenCalledOnce();
  });
  it('shares source/target validation with Verification without promoting unknown evidence', () => {
    const current = facts();
    current.verification = { batch: null, machine: null, classification: null, evidence: 'unknown', approval: 'unknown', repair: 'unknown' };
    const start = () => ({ kind: 'allowed', source: 'pending', target: 'running', next: { kind: 'none' } } as const);
    expect(assertModelTransition(identity, () => current, 'verification', 'running', start)).toMatchObject({ source: 'pending', target: 'running' });
    current.verification = { ...current.verification, batch: { status: 'unknown' } };
    expect(() => assertModelTransition(identity, () => current, 'verification', 'running', start)).toThrow();
  });
  it('returns a read-only decision without retaining or mutating facts', () => {
    const current = facts(); const before = structuredClone(current);
    expect(assertModelTransition(identity, () => current, 'run', 'pausing', () => decision)).toEqual(decision);
    expect(current).toEqual(before);
  });
});
