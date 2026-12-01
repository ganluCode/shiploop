import { existsSync, readFileSync } from 'node:fs';
import { selectTrustedGitAdapters } from '../../../../packages/core/src/adapters/fs/git-adapter-selection.ts';
import { createGitCommitDriver } from '../../../../packages/core/src/adapters/fs/git-commit-driver.ts';
import { createFeatureWorktreePreparer } from '../../../../packages/core/src/adapters/fs/feature-worktree-preparer.ts';
import { createIntegrationGitWorkspace } from '../../../../packages/core/src/adapters/fs/integration-git-workspace.ts';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { openCoreApplication } from '../../../../packages/core/src/adapters/composition.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../../packages/core/src/ports/runtime-capabilities.ts';
import { createTempSandbox } from '../../../helpers/temp-sandbox.ts';

const capture = vi.hoisted(() => ({ work: vi.fn(), batch: vi.fn(), dag: vi.fn(), repair: vi.fn(), reverify: vi.fn() }));
vi.mock('../../../../packages/core/src/adapters/batch-repair-execution.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../../packages/core/src/adapters/batch-repair-execution.ts')>();
  return { ...actual, createBatchRepairExecution: (...args: Parameters<typeof actual.createBatchRepairExecution>) => {
    capture.repair(args[0]); return actual.createBatchRepairExecution(...args);
  } };
});
vi.mock('../../../../packages/core/src/adapters/batch-reverification.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../../packages/core/src/adapters/batch-reverification.ts')>();
  return { ...actual, createBatchReverification: (...args: Parameters<typeof actual.createBatchReverification>) => {
    capture.reverify(args[0]); return actual.createBatchReverification(...args);
  } };
});
vi.mock('../../../../packages/core/src/adapters/work-execution.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../../packages/core/src/adapters/work-execution.ts')>();
  return { ...actual, assembleWorkExecution: (...args: Parameters<typeof actual.assembleWorkExecution>) => {
    capture.work(args[0]); return actual.assembleWorkExecution(...args);
  } };
});
vi.mock('../../../../packages/core/src/adapters/batch-delivery.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../../packages/core/src/adapters/batch-delivery.ts')>();
  return { ...actual, assembleBatchDelivery: (...args: Parameters<typeof actual.assembleBatchDelivery>) => {
    capture.batch(args[0]); return actual.assembleBatchDelivery(...args);
  } };
});
vi.mock('../../../../packages/core/src/adapters/dag-integration.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../../packages/core/src/adapters/dag-integration.ts')>();
  return { ...actual, assembleDagIntegration: (...args: Parameters<typeof actual.assembleDagIntegration>) => {
    capture.dag(args[0]); return actual.assembleDagIntegration(...args);
  } };
});
afterEach(() => vi.clearAllMocks());

it('keeps the filesystem default and selects a frozen static bundle for every Port', () => {
  const fallback = selectTrustedGitAdapters();
  expect(fallback).toBe(selectTrustedGitAdapters('filesystem'));
  expect(fallback.createGitCommitDriver).toBe(createGitCommitDriver);
  expect(fallback.createFeatureWorktreePreparer).toBe(createFeatureWorktreePreparer);
  expect(fallback.createIntegrationGitWorkspace).toBe(createIntegrationGitWorkspace);
  const selected = selectTrustedGitAdapters('simple-git');
  expect(Object.isFrozen(selected)).toBe(true);
  expect(Object.isFrozen(fallback)).toBe(true);
  for (const key of Object.keys(fallback) as (keyof typeof fallback)[]) {
    expect(typeof selected[key]).toBe('function');
    expect(selected[key]).not.toBe(fallback[key]);
  }
});

for (const module of ['composition', 'dag-integration', 'batch-delivery', 'batch-repair-execution', 'batch-reverification']) {
  it(`${module} routes every Git factory through the trusted bundle`, () => {
    const source = readFileSync(new URL(`../../../../packages/core/src/adapters/${module}.ts`, import.meta.url), 'utf8');
    // Guard lazy recovery/repair/finalization branches that startup does not execute.
    const calls = [...source.matchAll(/(?<![\w.])(createGitCommitDriver|createIntegrationGitWorkspace|createFeatureWorktreePreparer|createWorkspaceInspector|createFeatureWorktreeCleaner|createFeatureWorktreeDiscarder|createPlanningSnapshotWorktreePreparer)\s*\(/g)];
    expect(calls.map(match => match[1])).toEqual([]);
    expect(source).toContain('gitAdapters');
  });
}

for (const gitImplementation of [undefined, 'filesystem', 'simple-git'] as const) {
  it(`assembles trusted ${gitImplementation ?? 'default'} Git without launching Git`, async () => {
    const sandbox = createTempSandbox('shiploop-t005-');
    try {
      const app = await openCoreApplication({ dataRoot: sandbox.path,
        capabilityCatalog: createStaticRuntimeCapabilityCatalog([]),
        ...(gitImplementation === undefined ? {} : { gitImplementation }) });
      try {
        expect(app.workExecution).toBeDefined();
        expect(capture.work).toHaveBeenCalledOnce();
        expect(capture.batch).toHaveBeenCalledOnce();
        expect(capture.dag).toHaveBeenCalledOnce();
        const selected = selectTrustedGitAdapters(gitImplementation);
        expect(capture.batch.mock.calls[0][0].gitAdapters).toBe(selected);
        expect(capture.dag.mock.calls[0][0].gitAdapters).toBe(selected);
        expect(capture.repair).toHaveBeenCalledOnce();
        expect(capture.reverify).toHaveBeenCalledOnce();
        expect(capture.repair.mock.calls[0][0].gitAdapters).toBe(selected);
        expect(capture.reverify.mock.calls[0][0].gitAdapters).toBe(selected);
      } finally { await app.workExecution.close(); app.close(); }
    } finally { sandbox.cleanup(); }
  });
}

it('rejects unknown implementations before resolving the data root or opening SQLite', async () => {
  const sandbox = createTempSandbox('shiploop-t005-invalid-');
  try {
    for (const gitImplementation of [null, '', 'git', '../adapter.js', {}, true, 1]) {
      const dataRoot = join(sandbox.path, 'must-not-exist');
      await expect(openCoreApplication({ dataRoot, capabilityCatalog: createStaticRuntimeCapabilityCatalog([]), gitImplementation }))
        .rejects.toMatchObject({ kind: 'validation' });
      expect(existsSync(dataRoot)).toBe(false);
    }
    expect(capture.work).not.toHaveBeenCalled();
    expect(capture.batch).not.toHaveBeenCalled();
    expect(capture.dag).not.toHaveBeenCalled();
  } finally { sandbox.cleanup(); }
});
