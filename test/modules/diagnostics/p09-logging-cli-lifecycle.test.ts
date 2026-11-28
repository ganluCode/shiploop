import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn }));
import { startLoggingCli } from '../../helpers/p09-1/logging-cli.ts';

function child() {
  return Object.assign(new EventEmitter(), { pid: 42, stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn(() => true) });
}
afterEach(() => { vi.useRealTimers(); spawn.mockReset(); });

it('requires the real exit event even when CLI output claims completion', async () => {
  vi.useFakeTimers(); const process = child(); spawn.mockReturnValue(process);
  const cli = startLoggingCli(['debug', 'status'], '/sandbox', {}, 1000);
  let complete = false; void cli.exited.then(() => { complete = true; });
  process.stdout.emit('data', Buffer.from('{"ok":true}'));
  await vi.advanceTimersByTimeAsync(10); expect(complete).toBe(false);
  process.emit('exit', 0, null); process.emit('close', 0, null);
  expect(await cli.exited).toMatchObject({ exitObserved: true, timedOut: false, exit: { code: 0, signal: null } });
  expect(vi.getTimerCount()).toBe(0);
});

it('escalates timeout but cannot turn a killed process into successful completion', async () => {
  vi.useFakeTimers(); const process = child(); spawn.mockReturnValue(process);
  const cli = startLoggingCli([], '/sandbox', {}, 100);
  await vi.advanceTimersByTimeAsync(100); expect(process.kill).toHaveBeenCalledWith('SIGTERM');
  await vi.advanceTimersByTimeAsync(2000); expect(process.kill).toHaveBeenCalledWith('SIGKILL');
  process.emit('exit', null, 'SIGKILL'); process.emit('close', null, 'SIGKILL');
  expect(await cli.exited).toMatchObject({ timedOut: true, exitObserved: true, exit: { code: null, signal: 'SIGKILL' } });
  expect(vi.getTimerCount()).toBe(0);
});

it('reports unconfirmed stop and distinguishes close from observed exit', async () => {
  vi.useFakeTimers(); const process = child(); spawn.mockReturnValue(process);
  const cli = startLoggingCli([], '/sandbox', {}, 100);
  const stopping = expect(cli.stop()).rejects.toThrow('cli_exit_unconfirmed');
  await vi.advanceTimersByTimeAsync(4000); await stopping;
  process.emit('close', null, 'SIGKILL');
  expect(await cli.exited).toMatchObject({ exitObserved: false });
  expect(vi.getTimerCount()).toBe(0);
});
