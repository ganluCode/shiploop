import { expect, it } from 'vitest';
import { parseAppCliArgs } from '../../../../packages/cli/src/index.ts';

const projectId = '11111111-1111-4111-8111-111111111111';

it('accepts a stable task selector for effective configuration', () => {
  expect(parseAppCliArgs(['config', 'effective', '--project', projectId, '--task', 'task-1'], {}))
    .toMatchObject({ commandId: 'config.effective', projectId, taskId: 'task-1' });
});

for (const [flag, field] of [['--phase', 'phaseId'], ['--feature', 'featureId']] as const) {
  it(`accepts ${flag} for effective configuration`, () => {
    expect(parseAppCliArgs(['config', 'effective', '--project', projectId, flag, 'stable-id'], {}))
      .toMatchObject({ commandId: 'config.effective', [field]: 'stable-id' });
  });
}
it('rejects conflicting object selectors', () => {
  expect(() => parseAppCliArgs(['config', 'effective', '--project', projectId, '--task', 't', '--feature', 'f'], {})).toThrow();
});
