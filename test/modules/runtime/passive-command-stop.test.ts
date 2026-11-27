import { expect, it } from 'vitest';
import { observeCommandProcessStopped } from '../../../packages/core/src/adapters/process/command-process.ts';
const identity = { launchId: 'a503b29f-6550-48da-b981-b972c3d326f2', pid: 4242, processGroupId: 4242, startTime: 'test-start' };
it.each(['absent', 'reusedPid', 'reusedPidWithMembers', 'active', 'unknown', 'members', 'groupUnknown'] as const)('passive stop proof: %s', async mode => {
  const stopped = await observeCommandProcessStopped(identity, {
    readSupervisorRow: async () => mode === 'unknown' ? undefined : mode === 'active'
      ? { ...identity, command: `supervisor ${identity.launchId}` }
      : mode.startsWith('reusedPid') ? { ...identity, startTime: 'new-process', command: 'unrelated-process' } : null,
    listGroupMembers: async () => mode === 'members' || mode === 'reusedPidWithMembers' ? [4243] : mode === 'groupUnknown' ? undefined : [],
  });
  expect(stopped.confirmed).toBe(mode === 'absent' || mode === 'reusedPid');
});
