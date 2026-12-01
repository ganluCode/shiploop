import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(path, 'utf8');
const json = (path: string) => JSON.parse(read(path));
const root = 'test/index/phases/P09/features/P09-5';

describe('F-009 compatibility and delivery scope', () => {
  it('selects the declared macOS versions, existing Pi regression and both backend checks', () => {
    const workflow = read('.github/workflows/node-compatibility.yml');
    expect(workflow).toContain("node: ['22.19.0', '24.14.1', '26.7.0']");
    expect(workflow).toContain('runs-on: macos-15');
    expect(workflow).toContain('test/modules/runtime/p04-1-pi-composition.test.ts');
    expect(workflow).toContain('test/modules/runtime/p04-7-process-fault-matrix.test.ts');
    expect(workflow).toContain('npm run pack:local');
  });

  it('binds actual Task and Phase test files using the existing index schema', () => {
    const feature = json(`${root}/feature.json`);
    expect(feature.schema_version).toBe(1);
    expect(feature.tasks).toHaveLength(9);
    for (const task of feature.tasks) {
      const index = json(task.index);
      expect(index.schema_version).toBe(2);
      expect(index.task_id).toBe(task.task_id);
      for (const project of index.projects) for (const test of project.tests) {
        expect(existsSync(test.file)).toBe(true);
        expect(test.all === true || test.cases?.length > 0).toBe(true);
      }
    }
    for (const name of ['f007-phase-integration', 'f008-phase-integration']) {
      const index = json(`${root}/${name}.json`);
      expect(index.schema_version).toBe(2);
      for (const test of index.projects[0].tests) {
        expect(test.level).toBe('integration');
        expect(existsSync(test.file)).toBe(true);
      }
    }
  });

  it('selects compiled supervisor and both backend modules for artifact validation', () => {
    const smoke = read('scripts/smoke-built-entries.ts');
    expect(smoke).toContain('dist/adapters/process/command-supervisor.js');
    expect(smoke).toContain('dist/adapters/process/command-execution-backend.js');
    expect(smoke).toContain('dist/adapters/process/execa-command-backend.js');
    expect(smoke).toContain("import('execa')");
  });
});
