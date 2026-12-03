import { EventEmitter } from 'node:events';
import { runCommandSupervisor } from '../../../../packages/core/src/adapters/process/command-supervisor-runtime.ts';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { createExecaCommandBackend } from '../../../../packages/core/src/adapters/process/execa-command-backend.ts';
import { resolveCommandBackend, nativeCommandBackend } from '../../../../packages/core/src/adapters/process/command-execution-backend.ts';
import { createCommandProcessAdapter } from '../../../../packages/core/src/adapters/process/command-process.ts';

const input = { argv: ['tool', 'a b', '$HOME'], cwd: '/tmp', environment: { PATH: '/bin', SAFE: 'yes' } };
function subprocess(outcome: object, reject = false) {
  const promise = reject ? Promise.reject(outcome) : Promise.resolve(outcome);
  return Object.assign(promise, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
}

it('uses an explicit trusted registry and retains native availability', () => {
  expect(resolveCommandBackend('native')).toBe(nativeCommandBackend);
  expect(resolveCommandBackend('execa')).toBeTypeOf('function');
  expect(resolveCommandBackend('unknown')).toBeUndefined();
  expect(() => createCommandProcessAdapter({ backend: 'execa' })).not.toThrow();
});

it('invokes the selected Execa backend only after release and stops pending input on cancel', () => {
  const launchId = '11111111-2222-4333-8444-555555555555';
  const child = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() };
  const backend = vi.fn(() => child);
  const host = Object.assign(new EventEmitter(), { argv: ['node', 'supervisor', launchId], platform: 'darwin', pid: 4242,
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), connected: true,
    send: vi.fn(), disconnect: vi.fn(), exit: vi.fn(), exitCode: 0, kill: vi.fn() });
  vi.useFakeTimers();
  try {
    runCommandSupervisor(host as unknown as Parameters<typeof runCommandSupervisor>[0], name => name === 'execa' ? backend : undefined);
    expect(backend).not.toHaveBeenCalled();
    host.emit('message', { type: 'release', launchId, backend: 'execa', ...input });
    expect(backend).toHaveBeenCalledOnce();
    host.emit('message', { type: 'cancel', launchId });
    expect(child.stdin.destroyed).toBe(true);
  } finally { vi.clearAllTimers(); vi.useRealTimers(); }
});

it('passes isolated execution options and connects byte streams', async () => {
  const child = subprocess({ exitCode: 0, signal: undefined });
  const invoke = vi.fn(() => child);
  const done = vi.fn();
  const backend = createExecaCommandBackend(async () => invoke);
  const streams = backend(input, done);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
  expect(invoke).toHaveBeenCalledWith('tool', ['a b', '$HOME'], {
    cwd: '/tmp', env: input.environment, extendEnv: false, preferLocal: false,
    shell: false, detached: false, cleanup: false, buffer: false, stripFinalNewline: false,
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
  });
  streams.stdin.write('input');
  expect(child.stdin.read().toString()).toBe('input');
  child.stdout.write('output');
  expect(streams.stdout.read()?.toString()).toBe('output');
  await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith({ exitCode: 0, signal: null, reason: null }));
});

it.each([
  [{ exitCode: 7 }, { exitCode: 7, signal: null, reason: null }],
  [{ signal: 'SIGTERM' }, { exitCode: null, signal: 'SIGTERM', reason: null }],
  [{ code: 'ENOENT' }, { exitCode: null, signal: null, reason: 'missing_command' }],
  [{ code: 'EACCES' }, { exitCode: null, signal: null, reason: 'permission_denied' }],
  [{ code: 'EPERM' }, { exitCode: null, signal: null, reason: 'permission_denied' }],
  [{ code: 'OTHER' }, { exitCode: null, signal: null, reason: 'spawn_failed' }],
])('normalizes rejected outcomes %j', async (failure, expected) => {
  const done = vi.fn();
  createExecaCommandBackend(async () => () => subprocess(failure, true))(input, done);
  await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith(expected));
});

it('does not launch after its input is closed while the loader is pending', async () => {
  let resolve!: (runner: (file: string, args: readonly string[], options: Parameters<Awaited<ReturnType<NonNullable<Parameters<typeof createExecaCommandBackend>[0]>>>>[2]) => ReturnType<typeof subprocess>) => void;
  const pending = new Promise<(file: string, args: readonly string[], options: Parameters<Awaited<ReturnType<NonNullable<Parameters<typeof createExecaCommandBackend>[0]>>>>[2]) => ReturnType<typeof subprocess>>(yes => { resolve = yes; });
  const invoke = vi.fn(() => subprocess({ exitCode: 0 }));
  const done = vi.fn();
  const streams = createExecaCommandBackend(() => pending)(input, done);
  streams.stdin.destroy();
  resolve(invoke);
  await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
  expect(invoke).not.toHaveBeenCalled();
  expect(done).toHaveBeenCalledWith({ exitCode: null, signal: null, reason: 'spawn_failed' });
});

it.each(['load', 'call'])('reports %s failure without a native retry', async mode => {
  const done = vi.fn();
  const invoke = vi.fn(() => { throw new Error('secret'); });
  createExecaCommandBackend(async () => { if (mode === 'load') throw new Error('secret'); return invoke; })(input, done);
  await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith({ exitCode: null, signal: null, reason: 'spawn_failed' }));
  expect(invoke).toHaveBeenCalledTimes(mode === 'call' ? 1 : 0);
});
