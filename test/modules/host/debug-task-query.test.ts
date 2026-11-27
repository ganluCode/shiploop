import { expect, it } from 'vitest';
import { parseDebugLogQuery } from '../../../packages/host/src/runtime/http-transport.ts';

it('validates HTTP task selectors and pagination before forwarding', () => {
  expect(parseDebugLogQuery('taskId=task-a&runId=run-a&after=3&limit=2')).toEqual({ taskId: 'task-a', runId: 'run-a', after: 3, limit: 2 });
  for (const query of ['taskId=../x', 'taskId=a&taskId=b', 'other=x', 'after=-1', 'after=9007199254740992', 'limit=0', 'limit=201']) {
    expect(() => parseDebugLogQuery(query)).toThrow('debug_input_invalid');
  }
});
