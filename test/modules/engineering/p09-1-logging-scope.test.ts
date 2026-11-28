import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const root = 'test/index/phases/P09/features/P09-1';

describe('P09 logging verification scope', () => {
  it('registers every task index and existing phase scenario separately', () => {
    const feature = readJson(`${root}/feature.json`);
    expect(feature.tasks.map((task: { task_id: string }) => task.task_id)).toEqual(
      Array.from({ length: 8 }, (_, i) => `F-00${i + 1}`),
    );
    for (const task of feature.tasks) {
      const index = readJson(task.index);
      expect(index.task_id).toBe(task.task_id);
      for (const project of index.projects) for (const test of project.tests) expect(existsSync(test.file)).toBe(true);
    }
    const phase = readJson(`${root}/phase-integration.json`);
    expect(phase.projects[0].tests).toHaveLength(4);
    for (const test of phase.projects[0].tests) {
      expect(test.level).toBe('integration');
      expect(existsSync(test.file)).toBe(true);
    }
  });

  it('registers real logging checks in every existing macOS Node matrix job', () => {
    const workflow = readFileSync('.github/workflows/node-compatibility.yml', 'utf8');
    expect(workflow).toContain('runs-on: macos-15');
    for (const version of ['22.19.0', '24.14.1', '26.7.0']) expect(workflow).toContain(version);
    for (const file of ['pino-structured-log.test.ts', 'execution-debug-bridge.test.ts', 'execution-debug-task.test.ts']) {
      expect(workflow).toContain(`test/modules/diagnostics/${file}`);
      expect(existsSync(`test/modules/diagnostics/${file}`)).toBe(true);
    }
    expect(workflow).toContain('Pi and authentication regression');
  });
});
