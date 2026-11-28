import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const root = 'test/index/phases/P09/features/P09-2';
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

describe('P09-2 verification scope', () => {
  it('binds every Task to an existing v2 index and valid test paths', () => {
    const feature = json(`${root}/feature.json`);
    expect(feature.tasks.map((t: { task_id: string }) => t.task_id)).toEqual(
      Array.from({ length: 12 }, (_, i) => `F-${String(i + 1).padStart(3, '0')}`),
    );
    for (const task of feature.tasks) {
      const index = json(task.index);
      expect(index.schema_version).toBe(2);
      expect(index.task_id).toBe(task.task_id);
      expect(index.projects.map((p: { id: string }) => p.id)).toEqual(['shiploop']);
      for (const entry of index.projects[0].tests) {
        expect(entry.file).toMatch(/^test\/modules\/.+\.test\.(ts|js)$/);
        expect(existsSync(entry.file)).toBe(true);
        expect(entry.all === true || (Array.isArray(entry.cases) && entry.cases.length > 0)).toBe(true);
        if (entry.level !== undefined) expect(['unit', 'integration']).toContain(entry.level);
      }
    }
  });

  it('keeps all required Phase scenarios separate and prevents duplicate execution within their groups', () => {
    for (const [name, count] of [['phase-integration', 1], ['f005-phase-integration', 8], ['f006-phase-integration', 7], ['f007-phase-integration', 6], ['f010-phase-integration', 6], ['f011-phase-integration', 18], ['f012-phase-regression', 5]] as const) {
      const tests = json(`${root}/${name}.json`).projects[0].tests;
      expect(tests).toHaveLength(count);
      expect(new Set(tests.map((t: { file: string }) => t.file)).size).toBe(count);
      for (const test of tests) {
        expect(test.level).toBe('integration');
        expect(test.all).toBe(true);
        expect(existsSync(test.file)).toBe(true);
      }
    }
  });
});
