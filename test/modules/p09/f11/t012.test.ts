import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  F012_DOC_PATH,
  F012_EVIDENCE_PATH,
  F012_FEATURE_INDEX_PATH,
  F012_TASK_INDEX_PATH,
  F012_PHASE_INDEX_PATH,
  F012_REQUIRED_TEST_PATHS,
  F012_LAYERS,
  F012_SCENARIOS,
  F012_REQUIREMENTS_SHA256,
} from '../../../helpers/harness-config-f012/matrix.ts';

const ROOT = resolve(process.cwd());
const text = (path: string) => {
  const absolute = resolve(ROOT, path);
  expect(existsSync(absolute), path).toBe(true);
  return readFileSync(absolute, 'utf8');
};
const json = <T>(path: string): T => JSON.parse(text(path)) as T;

describe('P09-11 F-012 configuration delivery index', () => {
  it('binds the fixed requirements and keeps every verification layer honest', () => {
    const evidence = json<any>(F012_EVIDENCE_PATH);
    expect(evidence.requirements.sha256).toBe(F012_REQUIREMENTS_SHA256);
    expect(evidence.taskLocalCheck.status).toBe('executed');
    expect(evidence.taskLocalCheck.exitCode).toBe(0);
    expect(evidence.layers.map((layer: any) => [layer.id, layer.status])).toEqual(
      F012_LAYERS.map(layer => [layer.id, layer.status]),
    );
    expect(evidence.layers.find((layer: any) => layer.id === 'feature-gate').status).toBe('not_run');
    expect(evidence.layers.find((layer: any) => layer.id === 'phase-integration').status).toBe('not_run');
    expect(evidence.layers.find((layer: any) => layer.id === 'ci-full-repo').status).toBe('not_run');
    expect(text(F012_DOC_PATH)).toContain('真实付费模型');
  });

  it('registers only real Task/Feature tests and actual config callers', () => {
    const feature = json<any>(F012_FEATURE_INDEX_PATH);
    const task = json<any>(F012_TASK_INDEX_PATH);
    expect(feature.tasks.map((item: any) => item.task_id)).toEqual(
      Array.from({ length: 12 }, (_, index) => `F-${String(index + 1).padStart(3, '0')}`),
    );
    expect(task.projects[0].tests).toEqual([{ file: 'test/modules/p09/f11/t012.test.ts', all: true, level: 'unit' }]);
    for (const path of F012_REQUIRED_TEST_PATHS) {
      expect(existsSync(resolve(ROOT, path)), path).toBe(true);
      const taskId = path.match(/t(\d{3})\.test\.ts$/)?.[1];
      expect(taskId).toBeDefined();
      const taskIndexPath = `test/index/phases/P09/features/P09-11/tasks/F-${taskId!.replace(/^0+/, '').padStart(3, '0')}.json`;
      const index = json<any>(taskIndexPath);
      expect(index.projects[0].tests[0].file).toBe(path);
    }
    for (const path of ['packages/core/src/ports/execution-input-prepare.ts', 'packages/host/src/client/app-client.ts',
      'packages/cli/src/app-execute.ts', 'package.json', 'scripts/verify.ts']) {
      expect(text(F012_DOC_PATH)).toContain(path);
    }
  });

  it('describes configuration, transaction, freeze, rejection and process scenarios as not_run', () => {
    const phase = json<any>(F012_PHASE_INDEX_PATH);
    expect(phase.phase_status).toBe('not_run');
    expect(phase.projects[0].tests).toHaveLength(1);
    expect(phase.projects[0].tests[0].file).toBe('test/phase/p09/harness-configuration.test.ts');
    // Live existence may change when P09-12 delivers the registered asset.
    // The original not_run/absentAssets handoff remains recorded below.
    expect(new Set(F012_SCENARIOS.map(scenario => scenario.id)).size).toBe(F012_SCENARIOS.length);
    expect(F012_SCENARIOS.map(scenario => scenario.group)).toEqual(expect.arrayContaining([
      'configuration', 'transaction', 'freeze', 'rejection-process', 'delivery-record',
    ]));
    for (const scenario of F012_SCENARIOS) {
      expect(scenario.status).toBe('not_run');
      expect(scenario.expectedFacts.length).toBeGreaterThanOrEqual(4);
      expect(scenario.evidenceClasses.length).toBeGreaterThanOrEqual(3);
    }
  });

  it('recomputes evidence hashes and rejects a falsely executed phase asset', () => {
    const evidence = json<any>(F012_EVIDENCE_PATH);
    for (const item of evidence.evidence) {
      expect(existsSync(resolve(ROOT, item.path)), item.path).toBe(true);
      expect(createHash('sha256').update(readFileSync(resolve(ROOT, item.path))).digest('hex')).toBe(item.sha256);
    }
    const phase = json<any>(F012_PHASE_INDEX_PATH);
    expect(evidence.absentAssets).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: phase.projects[0].tests[0].file, reason: expect.any(String) }),
    ]));
    expect(text(F012_DOC_PATH)).toContain('not_run');
    expect(text(F012_DOC_PATH)).toContain(F012_REQUIREMENTS_SHA256);
  });
});
