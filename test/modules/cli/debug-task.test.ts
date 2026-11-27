import { beforeEach, expect, it, vi } from 'vitest';

const stub = vi.hoisted(() => ({ debugLogs: vi.fn(), close: vi.fn() }));
vi.mock('shiploop-host', () => ({
  resolveConnectDataRoot: () => ({ canonicalRoot: '/tmp/test' }),
  connectToHost: async () => stub,
}));
import { runDebugCli } from '../../../packages/cli/src/debug.ts';

beforeEach(() => { stub.debugLogs.mockReset(); stub.close.mockReset(); });
it('passes task selector and renders legacy text and JSON receipts', async () => {
  const row = { time: '2026-01-01', event: 'task.work', phase: 'end', taskCode: 'F-1', facts: { status: 'done' } };
  stub.debugLogs.mockResolvedValue({ records: [row], cursor: 11, oldestSequence: 10, truncated: false });
  const out: string[] = [], err: string[] = [];
  const io = { stdout: (value: string) => out.push(value), stderr: (value: string) => err.push(value) };
  expect((await runDebugCli({ args: ['debug', 'logs', '--task', 'task-a', '--run', 'run-a', '--after', '5'], io })).exitCode).toBe(0);
  expect(stub.debugLogs).toHaveBeenCalledWith({ taskId: 'task-a', runId: 'run-a', after: 5, limit: 100 });
  expect(out.join('')).toContain('F-1 | task.work end');
  expect(err.join('')).toContain('debug_history_rotated');
  out.length = 0;
  expect((await runDebugCli({ args: ['debug', 'logs', '--task', 'task-a', '--json'], io })).exitCode).toBe(0);
  expect(JSON.parse(out[0]!).result.records[0]).toEqual(row);
  expect(stub.close).toHaveBeenCalledTimes(2);
});
