import { describe, expect, it, vi } from 'vitest';
import {
  validateNodeCheckReport,
  createNodeTaskVerificationExecutor,
  createFeatureNodeVerificationExecutor,
} from '../../../packages/core/src/application/node-task-verification.js';

const report = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  protocol: 'shiploop.node-check',
  collected: true,
  testCount: 2,
  targets: ['test/unit/a.test.ts', 'test/unit/b.test.ts'],
  ...overrides,
});

describe('P03-7 F-005 Node Task verification', () => {
  it.each(['lease_cancelled', 'parent_expired'])('does not launch a Feature check when %s', async reason => {
    let starts = 0;
    const controller = new AbortController();
    if (reason === 'lease_cancelled') controller.abort();
    const executor = createFeatureNodeVerificationExecutor({
      nowUtcMs: () => 1000,
      processes: { async start() { starts++; throw new Error('must_not_start'); } },
      artifacts: {} as never, files: {} as never,
      verification: {
        createVerificationBatchInTransaction: () => ({ batch: { revision: 1 }, created: true }),
        getVerificationBatch: () => ({ revision: 1 }),
        saveCheckResultInTransaction: () => ({ result: { id: 'not-run', status: 'not_run' } }),
        finalizeVerificationBatchInTransaction: () => ({ status: 'inconclusive' }),
      } as never,
      atomic: { transact: (_operation: string, callback: (tx: unknown) => unknown) => callback({}) } as never,
      resolveCwd: async () => '/tmp/project', resolveEnvironment: () => ({}), confirmProcessIdentity: async () => {},
      resolveFeatureAttempt: () => ({ taskId: 'task-1', attemptId: 'attempt-1' }),
    });
    const check = { checkKey: 'unit', scope: 'module' as const, kind: 'command' as const, argv: ['node', 'check.js'],
      cwdRef: null, environmentRef: null, timeout: 1000, required: true, requirementRefs: [] };
    const result = await executor.start({ projectId: 'project-1', featureId: 'feature-1', runId: 'run-1', batchId: 'batch-1',
      operation: 'FeatureVerification.full', executionVersion: 1, signal: controller.signal,
      deadlineUtcMs: reason === 'parent_expired' ? 999 : undefined,
      codeIdentity: { headCommit: 'a'.repeat(40), codeDigest: 'b'.repeat(64) },
      policyDigest: 'c'.repeat(64), environmentSummary: {}, targets: ['unit'],
      plan: { status: 'ready', mode: 'full_fallback', affectedModules: [], coveredModules: [], selectedChecks: [check],
        selectedCheckKeys: ['unit'], unselectedCheckKeys: [], reasonCode: 'feature_scope_configured', reason: 'unit', candidateDigest: null, candidateRejection: null },
    });
    expect(result.status).toBe('inconclusive');
    expect(starts).toBe(0);
  });
  it('reuses a finalized batch with its original timestamp and never launches checks', async () => {
    let launches = 0;
    const create = vi.fn((_tx: unknown, value: any) => {
      expect(value.startedAtUtcMs).toBe(100);
      return { batch: { revision: 2, status: 'passed' }, created: false };
    });
    const executor = createNodeTaskVerificationExecutor({
      processes: { async start() { launches++; throw new Error('must not launch'); } }, artifacts: {} as never, files: {} as never,
      verification: { createVerificationBatchInTransaction: create,
        getVerificationBatch: () => ({ revision: 2, status: 'passed', startedAtUtcMs: 100 }),
        listCheckResults: () => [{ checkKey: 'unit', status: 'passed', id: 'result-1', outputArtifactId: 'artifact-1' }] } as never,
      atomic: { transact: (_operation: string, callback: (tx: unknown) => unknown) => callback({}) } as never,
      nowUtcMs: () => 500, resolveCwd: async () => '/tmp/project', resolveEnvironment: () => ({}),
    });
    const result = await executor.start({ projectId: 'p', featureId: 'f', runId: 'r', taskId: 't', attemptId: 'a',
      executionVersion: 1, batchId: 'batch', operation: 'TaskVerification.local', codeDigest: 'a'.repeat(64), policyDigest: 'b'.repeat(64),
      environmentSummary: {}, plan: { status: 'ready', selectedChecks: [{ checkKey: 'unit', scope: 'task', kind: 'command',
        argv: ['node', 'check.js'], cwdRef: null, environmentRef: null, timeout: 1000, required: true, requirementRefs: [] }] }, targets: ['unit'] });
    expect(result).toMatchObject({ batchId: 'batch', status: 'passed', results: [{ resultId: 'result-1', reason: 'replayed', outputArtifactId: 'artifact-1' }] });
    expect(launches).toBe(0);
  });

  it('does not relaunch an existing running batch with no saved checks', async () => {
    let launches = 0;
    const executor = createNodeTaskVerificationExecutor({
      processes: { async start() { launches++; throw new Error('must not launch'); } }, artifacts: {} as never, files: {} as never,
      verification: {
        createVerificationBatchInTransaction: () => ({ batch: { revision: 1, status: 'running' }, created: false }),
        getVerificationBatch: () => ({ revision: 1, status: 'running' }), listCheckResults: () => [],
      } as never,
      atomic: { transact: (_operation: string, callback: (tx: unknown) => unknown) => callback({}) } as never,
      resolveCwd: async () => '/tmp/project', resolveEnvironment: () => ({}),
    });
    await expect(executor.start({ projectId: 'p', featureId: 'f', runId: 'r', taskId: 't', attemptId: 'a',
      executionVersion: 1, batchId: 'batch', operation: 'TaskVerification.local', codeDigest: 'a'.repeat(64), policyDigest: 'b'.repeat(64),
      environmentSummary: {}, plan: { status: 'ready', selectedChecks: [{ checkKey: 'unit', scope: 'task', kind: 'command',
        argv: ['node', 'check.js'], cwdRef: null, environmentRef: null, timeout: 1000, required: true, requirementRefs: [] }] }, targets: ['unit'] }))
      .rejects.toThrow('Verification batch already exists and is still running');
    expect(launches).toBe(0);
  });

  it('coalesces simultaneous requests for the same batch before checks are started', async () => {
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    let creates = 0, starts = 0;
    const executor = createNodeTaskVerificationExecutor({
      processes: { async start() { starts++; throw new Error('controlled failure'); } },
      artifacts: {} as never, files: {} as never,
      verification: {
        createVerificationBatchInTransaction: () => { creates++; return { batch: { revision: 1 }, created: true }; },
        getVerificationBatch: () => ({ revision: 1 }),
        saveCheckResultInTransaction: () => ({ result: { id: 'result-1', status: 'error' } }),
        finalizeVerificationBatchInTransaction: () => ({ status: 'error' }),
      } as never,
      atomic: { transact: (_operation: string, callback: (tx: unknown) => unknown) => callback({}) } as never,
      resolveCwd: async () => { await barrier; return '/tmp/project'; }, resolveEnvironment: () => ({}),
      confirmProcessIdentity: async () => {},
    });
    const input = { projectId: 'project-1', featureId: 'feature-1', runId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1',
      executionVersion: 1, batchId: 'batch-1', operation: 'TaskVerification.local', codeDigest: 'a'.repeat(64), policyDigest: 'b'.repeat(64),
      environmentSummary: {}, plan: { status: 'ready' as const, selectedChecks: [{ checkKey: 'unit', scope: 'task' as const,
        kind: 'command' as const, argv: ['node', 'check.js'], cwdRef: null, environmentRef: null, timeout: 1000, required: true, requirementRefs: [] }] }, targets: ['unit'] };
    const first = executor.start(input);
    const second = executor.start({ ...input });
    expect(second).toBe(first);
    await expect(executor.start({ ...input, codeDigest: 'c'.repeat(64) })).rejects.toThrow('Verification batch request identity mismatch');
    release();
    await Promise.all([first, second]);
    expect(creates).toBe(1);
    expect(starts).toBe(1);
  });

  it('accepts only a trusted non-empty report covering the planned targets', () => {
    expect(validateNodeCheckReport(report(), ['test/unit/a.test.ts'])).toMatchObject({
      testCount: 2,
      targets: ['test/unit/a.test.ts', 'test/unit/b.test.ts'],
    });
    expect(() => validateNodeCheckReport(report({ testCount: 0 }), ['test/unit/a.test.ts']))
      .toThrow(/testCount/);
    expect(() => validateNodeCheckReport(report({ collected: false }), ['test/unit/a.test.ts']))
      .toThrow(/collected/);
    expect(() => validateNodeCheckReport(report({ targets: ['test/unit/other.test.ts'] }), ['test/unit/a.test.ts']))
      .toThrow(/target/);
    expect(() => validateNodeCheckReport('{"ok":true}', ['test/unit/a.test.ts']))
      .toThrow();
  });

  it('does not start a process before durable identity confirmation', async () => {
    const starts: string[] = [];
    const executor = createNodeTaskVerificationExecutor({
      processes: {
        async start(_request, confirm) {
          const identity = { launchId: '00000000-0000-4000-8000-000000000001', pid: 42, processGroupId: 42, startTime: 't' };
          await confirm(identity);
          starts.push(identity.launchId);
          throw new Error('test stop');
        },
      },
      artifacts: {} as never,
      files: {} as never,
      verification: {
        createVerificationBatchInTransaction: () => ({ batch: { revision: 1 }, created: true }),
        getVerificationBatch: () => ({ revision: 1 }),
        saveCheckResultInTransaction: () => ({ result: { id: 'result-1', status: 'error' } }),
        finalizeVerificationBatchInTransaction: () => ({ status: 'inconclusive' }),
      } as never,
      atomic: { transact: (_operation: string, callback: (tx: unknown) => unknown) => callback({}) } as never,
      resolveCwd: async () => '/tmp/project',
      resolveEnvironment: () => ({ PATH: '/usr/bin' }),
      confirmProcessIdentity: async () => {},
    });
    const result = await executor.start({
      projectId: 'project-1', operation: 'op-1', batchId: 'batch-1',
      plan: { status: 'ready', selectedChecks: [{ checkKey: 'unit', scope: 'task', kind: 'command', argv: ['node', 'check.js'], cwdRef: '.', environmentRef: null, timeout: 1000, required: true, requirementRefs: [] }] },
      targets: ['test/unit/a.test.ts'],
      codeDigest: 'a'.repeat(64), policyDigest: 'b'.repeat(64), environmentSummary: {},
      featureId: 'feature-1', runId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1', executionVersion: 1,
    });
    expect(result).toMatchObject({ status: 'inconclusive' });
    expect(starts).toEqual([expect.any(String)]);
  });
});
