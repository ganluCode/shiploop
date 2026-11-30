import { execFile } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCommandProcessAdapter, createPassiveStopCensus, observeCommandProcessStopped, realStopProbe } from '../../../../packages/core/src/adapters/process/command-process.ts';
import type { StopEscalationProbe } from '../../../../packages/core/src/adapters/process/stop-escalation.ts';

vi.mock('node:child_process', () => ({ execFile: vi.fn(), spawn: vi.fn() }));
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

const identity = { launchId: '11111111-2222-4333-8444-555555555555', pid: 4242,
  processGroupId: 4242, startTime: 'Fri Oct 23 07:15:34 2026' };
const row = { ...identity, command: `node supervisor.js ${identity.launchId}` };

describe('durable recovery shared by native and Execa', () => {
  it.each(['native', 'execa'] as const)('%s recovers an identity from either backend and rechecks without another signal', async backend => {
    let present = true;
    let now = 0;
    const signal = vi.fn(() => true);
    const probe: StopEscalationProbe = { readSupervisorRow: async () => row,
      listGroupMembers: async () => present ? [4242, 4243] : [], signalGroup: signal,
      delay: async ms => { now += ms; }, nowUtcMs: () => now };
    const adapter = createCommandProcessAdapter({ backend, stopProbe: probe, stopConfirmMs: 100 });
    expect(await adapter.recoverStop!(JSON.parse(JSON.stringify(identity)))).toEqual({ confirmed: false });
    present = false;
    expect(await adapter.recoverStop!(identity)).toEqual({ confirmed: true });
    expect(signal).toHaveBeenCalledTimes(1);
  });

  it.each(['native', 'execa'] as const)('%s keeps unknown and reused identities safe', async backend => {
    let state: 'unknown' | 'reused' | 'absent' = 'unknown';
    const signal = vi.fn(() => true);
    const members = vi.fn(async () => []);
    const probe: StopEscalationProbe = { readSupervisorRow: async () => state === 'unknown' ? undefined : state === 'absent' ? null : { ...row, startTime: 'reused' },
      listGroupMembers: members, signalGroup: signal, delay: async () => {} };
    const adapter = createCommandProcessAdapter({ backend, stopProbe: probe, stopConfirmMs: 100 });
    expect(await adapter.recoverStop!({ ...identity, pid: 1 })).toEqual({ confirmed: false });
    state = 'reused';
    expect(await adapter.recoverStop!(identity)).toEqual({ confirmed: false });
    expect(members).not.toHaveBeenCalled();
    state = 'absent';
    expect(await adapter.recoverStop!(identity)).toEqual({ confirmed: true });
    expect(signal).not.toHaveBeenCalled();
  });

  it('passively observes a fresh census without signalling and keeps incomplete census uncertain', async () => {
    const census = await createPassiveStopCensus(async () => `4242 4242 Z ${identity.startTime} (node)\n4243 4242 S ${identity.startTime} child`);
    expect(await observeCommandProcessStopped(identity, census)).toEqual({ confirmed: false });
    const absent = await createPassiveStopCensus(async () => `12 12 S ${identity.startTime} other`);
    expect(await observeCommandProcessStopped(identity, absent)).toEqual({ confirmed: true });
    const failed = await createPassiveStopCensus(async () => { throw new Error('ps failed'); });
    expect(await observeCommandProcessStopped(identity, failed)).toEqual({ confirmed: false });
  });

  it('independently inventories zombie descendants and preserves uncertainty on census failure', async () => {
    let members: string | Error = '4242 4242\n4243 4242';
    vi.mocked(execFile).mockImplementation(((...args: unknown[]) => {
      const columns = (args[1] as string[])[1];
      const result = columns === 'pid=,pgid=,stat=,lstart=,command='
        ? `4242 4242 Z ${identity.startTime} (node)` : members;
      const callback = args.at(-1) as (error: Error | null, stdout: string) => void;
      callback(result instanceof Error ? result : null, typeof result === 'string' ? result : '');
      return {} as ChildProcess;
    }) as typeof execFile);
    const signal = vi.spyOn(process, 'kill');
    const adapter = createCommandProcessAdapter({ backend: 'execa', stopConfirmMs: 100 });
    expect(await adapter.recoverStop!(identity)).toEqual({ confirmed: false });
    members = new Error('ps failed');
    expect(await adapter.recoverStop!(identity)).toEqual({ confirmed: false });
    members = '12 12';
    expect(await adapter.recoverStop!(identity)).toEqual({ confirmed: true });
    expect(signal).not.toHaveBeenCalled();
  });

  it.each(['', 'garbled process census'])('does not interpret malformed supervisor census as absence: %j', async output => {
    vi.mocked(execFile).mockImplementation(((...args: unknown[]) => {
      const callback = args.at(-1) as (error: Error | null, stdout: string) => void;
      callback(null, output);
      return {} as ChildProcess;
    }) as typeof execFile);
    expect(await realStopProbe.readSupervisorRow(identity.pid)).toBeUndefined();
    expect(await realStopProbe.listGroupMembers(identity.processGroupId)).toBeUndefined();
  });
});
