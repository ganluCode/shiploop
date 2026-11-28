import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { runCommandSupervisor } from '../../../../packages/core/src/adapters/process/command-supervisor-runtime.ts';
import { nativeCommandBackend, resolveCommandBackend } from '../../../../packages/core/src/adapters/process/command-execution-backend.ts';
import type { CommandExecutionBackend } from '../../../../packages/core/src/adapters/process/command-execution-backend.ts';
import { matchesSupervisorIdentity } from '../../../../packages/core/src/adapters/process/stop-escalation.ts';
import { createCommandProcessAdapter } from '../../../../packages/core/src/adapters/process/command-process.ts';

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), execFile: vi.fn() }));
vi.mock('node:child_process', () => mocks);
afterEach(() => { vi.clearAllMocks(); vi.useRealTimers(); });

it('rejects unregistered trusted backend selections before launch', () => {
  expect(() => createCommandProcessAdapter({ backend: 'arbitrary-module' } as never)).toThrow(TypeError);
  expect(mocks.spawn).not.toHaveBeenCalled();
});

it('retains platform and request boundaries', async () => {
  const input = { argv: ['echo', '; $HOME'], cwd: '/tmp', environment: {}, timeoutMs: 1000,
    maxInputBytes: 65536, maxOutputBytes: 65536 };
  const confirm = vi.fn();
  await expect(createCommandProcessAdapter({ platform: 'linux' }).start(input, confirm))
    .rejects.toMatchObject({ reason: 'unsupported_platform' });
  for (const change of [{ backend: 'native' }, { module: '/tmp/custom.js' }, { cwd: 'relative' },
    { maxInputBytes: 1 }, { stdin: new Uint8Array(65536) }]) {
    await expect(createCommandProcessAdapter().start({ ...input, ...change }, confirm))
      .rejects.toMatchObject({ reason: 'invalid_input' });
  }
  expect(confirm).not.toHaveBeenCalled();
  expect(mocks.spawn).not.toHaveBeenCalled();
});

const launchId = '11111111-2222-4333-8444-555555555555';
function pipes() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
}
function supervisor(backend: CommandExecutionBackend) {
  const host = Object.assign(pipes(), {
    argv: ['node', 'command-supervisor.ts', launchId], platform: 'darwin', pid: 4242,
    connected: true, exitCode: 0, exit: vi.fn((): never => { throw new Error('supervisor exit'); }), kill: vi.fn(),
    send: vi.fn(), disconnect: vi.fn(() => { host.connected = false; host.emit('disconnect'); }),
  });
  runCommandSupervisor(host as Parameters<typeof runCommandSupervisor>[0],
    name => name === 'native' ? backend : undefined);
  return host;
}
const release = { type: 'release', launchId, backend: 'native', argv: ['echo', '; $HOME'],
  cwd: '/tmp', environment: { PATH: '/usr/bin:/bin' } };

it.each(['cancel', 'disconnect', 'wrong-id', 'unknown-backend', 'timeout'])
('does not invoke the backend after pre-release %s', (mode) => {
  vi.useFakeTimers();
  const backend = vi.fn(() => pipes());
  const host = supervisor(backend);
  expect(host.send).toHaveBeenCalledWith({ type: 'ready', launchId, pid: 4242, processGroupId: 4242 }, expect.any(Function));
  expect(backend).not.toHaveBeenCalled();
  if (mode === 'cancel') host.emit('message', { type: 'cancel', launchId });
  if (mode === 'disconnect') host.disconnect();
  if (mode === 'wrong-id') host.emit('message', { ...release, launchId: 'wrong' });
  if (mode === 'unknown-backend') host.emit('message', { ...release, backend: '/tmp/module.js' });
  if (mode === 'timeout') vi.advanceTimersByTime(5000);
  host.emit('message', release);
  expect(backend).not.toHaveBeenCalled();
  expect(host.disconnect).toHaveBeenCalled();
});

it('uses the registered native implementation only after release and normalizes outcomes once', () => {
  vi.useFakeTimers();
  const child = pipes();
  mocks.spawn.mockReturnValue(child);
  mocks.execFile.mockImplementation((_file, _args, _options, callback) => {
    queueMicrotask(() => callback(null, '4242 4242\n'));
    return { pid: 4343 };
  });
  expect(resolveCommandBackend('native')).toBe(nativeCommandBackend);
  expect(resolveCommandBackend('toString')).toBeUndefined();
  const host = supervisor(nativeCommandBackend);
  expect(mocks.spawn).not.toHaveBeenCalled();
  host.emit('message', release);
  expect(mocks.spawn).toHaveBeenCalledWith('echo', ['; $HOME'], {
    cwd: '/tmp', env: { PATH: '/usr/bin:/bin' }, shell: false, detached: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  host.emit('message', release);
  expect(mocks.spawn).toHaveBeenCalledTimes(1);
  host.emit('disconnect');
});

it.each([
  [undefined, 0, null, null], [undefined, 7, null, null], [undefined, null, 'SIGTERM', null],
  ['ENOENT', -2, null, 'missing_command'], ['EACCES', -1, null, 'permission_denied'],
  ['EPERM', -1, null, 'permission_denied'], ['OTHER', -1, null, 'spawn_failed'],
])('normalizes native error %s / exit %s / signal %s', (code, exitCode, signal, reason) => {
  const child = pipes();
  mocks.spawn.mockReturnValue(child);
  const complete = vi.fn();
  nativeCommandBackend(release, complete);
  if (code) child.emit('error', Object.assign(new Error('secret'), { code }));
  child.emit('exit', exitCode, signal);
  child.emit('close', exitCode, signal);
  expect(complete).toHaveBeenCalledExactlyOnceWith({ exitCode: reason ? null : exitCode, signal, reason });
});

it.each(['accepted', 'reject', 'wrong-id', 'abort', 'disconnect', 'identity-mismatch'])
('preserves ready / OS identity / Core confirm / backend order: %s', async (mode) => {
  const events: string[] = [];
  const backend = vi.fn();
  let id = '';
  const child = Object.assign(pipes(), {
    pid: 4242, connected: true,
    send: vi.fn((message, callback) => {
      if (message.type === 'release') { events.push('backend'); backend(message); }
      callback?.(null);
    }),
    kill: vi.fn(() => { child.connected = false; child.emit('close'); return true; }),
  });
  mocks.spawn.mockImplementation((_file, args) => {
    id = args.at(-1);
    events.push('supervisor');
    queueMicrotask(() => { events.push('ready'); child.emit('message', { type: 'ready', launchId: id, pid: 4242, processGroupId: 4242 }); });
    return child;
  });
  mocks.execFile.mockImplementation((_file, args, _options, callback) => {
    if (args[0] === '-p') {
      events.push('identity');
      callback(null, `4242 4242 Mon Oct 10 10:10:10 2026 node command-supervisor.js ${mode === 'identity-mismatch' ? 'wrong' : id}`);
    } else callback(null, '');
    return { pid: 4343 };
  });
  const controller = new AbortController();
  const input = { argv: ['echo', '; $HOME'], cwd: '/tmp', environment: { APPROVED: 'original' },
    stdin: new Uint8Array([1, 2]), timeoutMs: 1000, maxInputBytes: 65536, maxOutputBytes: 65536 };
  let acknowledge!: (value: { launchId: string }) => void;
  let reject!: (error: Error) => void;
  const barrier = new Promise<{ launchId: string }>((yes, no) => { acknowledge = yes; reject = no; });
  const confirm = vi.fn(async () => { events.push('confirm'); return barrier; });
  const pending = createCommandProcessAdapter({ backend: 'native', stopProbe: {
    readSupervisorRow: async () => null, listGroupMembers: async () => [], signalGroup: () => false, delay: async () => {},
  } }).start(input, confirm, controller.signal);
  if (mode === 'identity-mismatch') {
    await expect(pending).rejects.toMatchObject({ reason: 'handshake_failed' });
    expect(confirm).not.toHaveBeenCalled();
  } else {
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(events).toEqual(['supervisor', 'ready', 'identity', 'confirm']);
    expect(backend).not.toHaveBeenCalled();
    input.argv[1] = 'changed'; input.environment.APPROVED = 'changed'; input.stdin[0] = 9;
    if (mode === 'reject') reject(new Error('secret'));
    else if (mode === 'abort') controller.abort();
    else if (mode === 'disconnect') child.kill();
    else acknowledge({ launchId: mode === 'wrong-id' ? 'wrong' : id });
    if (mode === 'accepted') {
      const handle = await pending;
      expect(events).toEqual(['supervisor', 'ready', 'identity', 'confirm', 'backend']);
      expect(backend).toHaveBeenCalledExactlyOnceWith({ type: 'release', launchId: id, backend: 'native',
        argv: ['echo', '; $HOME'], cwd: '/tmp', environment: { APPROVED: 'original', PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } });
      expect(child.stdin.read()).toEqual(Buffer.from([1, 2]));
      child.emit('message', { type: 'result', launchId: id, exitCode: 0, signal: null, reason: null });
      child.emit('close');
      expect(await handle.result).toMatchObject({ exitCode: 0, reason: null, stop: { confirmed: true } });
    } else {
      await expect(pending).rejects.toMatchObject({ reason: mode === 'abort' ? 'start_aborted'
        : mode === 'disconnect' ? 'handshake_failed' : 'confirmation_failed' });
      acknowledge({ launchId: id });
    }
  }
  if (mode !== 'accepted') expect(backend).not.toHaveBeenCalled();
});

it('handles a native launch error whose only terminal event is close', () => {
  const child = pipes();
  mocks.spawn.mockReturnValue(child);
  const complete = vi.fn();
  nativeCommandBackend(release, complete);
  child.emit('error', Object.assign(new Error('secret'), { code: 'ENOENT' }));
  child.emit('close', -2, null);
  expect(complete).toHaveBeenCalledExactlyOnceWith({ exitCode: null, signal: null, reason: 'missing_command' });
});

it('settles a synchronous backend failure through the group census without fallback', async () => {
  const backend = vi.fn(() => { throw Object.assign(new Error('secret'), { code: 'EACCES' }); });
  mocks.execFile.mockImplementation((_file, _args, _options, callback) => {
    queueMicrotask(() => callback(null, '4242 4242\n'));
    return { pid: 4343 };
  });
  const host = supervisor(backend);
  host.emit('message', release);
  await Promise.resolve();
  expect(host.send).toHaveBeenLastCalledWith({ type: 'result', launchId,
    exitCode: null, signal: null, reason: 'permission_denied' }, expect.any(Function));
  expect(host.disconnect).toHaveBeenCalledOnce();
  expect(backend).toHaveBeenCalledOnce();
  expect(mocks.spawn).not.toHaveBeenCalled();
});

it('keeps launchId as the final OS identity argument', () => {
  const identity = { launchId, pid: 4242, processGroupId: 4242, startTime: 'OS time' };
  const row = { ...identity, command: `node command-supervisor.js ${launchId}` };
  expect(matchesSupervisorIdentity(row, identity)).toBe(true);
  expect(matchesSupervisorIdentity({ ...row, command: `${row.command} native` }, identity)).toBe(false);
});

