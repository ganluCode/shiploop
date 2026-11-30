import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { runCommandSupervisor } from '../../../../packages/core/src/adapters/process/command-supervisor-runtime.ts';
import { confirmGroupAbsence, forceStopControlledGroup } from '../../../../packages/core/src/adapters/process/stop-escalation.ts';
import type { StopEscalationProbe } from '../../../../packages/core/src/adapters/process/stop-escalation.ts';

const launchId = '11111111-2222-4333-8444-555555555555';
const input = { argv: ['tool'], cwd: '/tmp', environment: { PATH: '/bin' } };

function host() {
  return Object.assign(new EventEmitter(), {
    argv: ['node', 'supervisor', launchId], platform: 'darwin', pid: 4242,
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), connected: true,
    send: vi.fn((_message: unknown, callback?: (error?: Error) => void) => callback?.()),
    disconnect: vi.fn(), exit: vi.fn(), exitCode: 0, kill: vi.fn(),
  });
}

describe('F-004 Execa cancellation and bounded stop coordination', () => {
  it('cancels the Execa child once while retaining the supervisor group stop path', () => {
    vi.useFakeTimers();
    try {
      const supervisor = host();
      const execaStop = vi.fn();
      const child = Object.assign({ stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() }, {
        stop: execaStop,
      });
      const backend = vi.fn(() => child);
      runCommandSupervisor(supervisor as unknown as Parameters<typeof runCommandSupervisor>[0],
        name => name === 'execa' ? backend : undefined);

      supervisor.emit('message', { type: 'release', launchId, backend: 'execa', ...input });
      supervisor.emit('message', { type: 'cancel', launchId });
      supervisor.emit('message', { type: 'cancel', launchId });

      expect(execaStop).toHaveBeenCalledOnce();
      expect(child.stdin.destroyed).toBe(true);
      expect(supervisor.kill).toHaveBeenCalledWith(-supervisor.pid, 'SIGTERM');
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('does not let a late Execa completion create a second result after cancellation', async () => {
    const supervisor = host();
    let complete!: (outcome: { exitCode: number | null; signal: string | null; reason: null }) => void;
    const child = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() };
    const backend = (_input: unknown, done: (outcome: { exitCode: number | null; signal: string | null; reason: null }) => void) => {
      complete = outcome => done(outcome);
      return child;
    };
    runCommandSupervisor(supervisor as unknown as Parameters<typeof runCommandSupervisor>[0],
      name => name === 'execa' ? (backend as never) : undefined);
    supervisor.emit('message', { type: 'release', launchId, backend: 'execa', ...input });
    supervisor.emit('message', { type: 'cancel', launchId });
    complete({ exitCode: 0, signal: null, reason: null });
    complete({ exitCode: 1, signal: null, reason: null });
    await vi.waitFor(() => {
      const results = supervisor.send.mock.calls.filter(([message]) =>
        (message as { type?: string }).type === 'result');
      expect(results).toHaveLength(1);
      expect(results[0]?.[0]).toMatchObject({ type: 'result', exitCode: 0 });
    });
  });

  it('keeps the first timeout reason and bounds confirmation polling', async () => {
    let now = 0;
    let polls = 0;
    const probe: StopEscalationProbe = {
      readSupervisorRow: async () => null,
      listGroupMembers: async () => { polls += 1; return [4242]; },
      signalGroup: () => false,
      delay: async ms => { now += ms; },
      nowUtcMs: () => now,
    };
    await expect(confirmGroupAbsence({ launchId, pid: 4242, processGroupId: 4242, startTime: 'x' }, probe,
      { confirmMs: 100, pollMs: 20 })).resolves.toBe(false);
    expect(polls).toBeGreaterThan(1);
    expect(polls).toBeLessThan(10);
  });

  it('never reports stopped when identity or group absence proof is unavailable', async () => {
    const probe: StopEscalationProbe = {
      readSupervisorRow: async () => undefined,
      listGroupMembers: async () => [],
      signalGroup: () => true,
      delay: async () => {},
    };
    await expect(forceStopControlledGroup({ launchId, pid: 4242, processGroupId: 4242, startTime: 'x' }, probe,
      { confirmMs: 100, pollMs: 20 })).resolves.toMatchObject({ confirmed: false, escalated: false });
  });
});
