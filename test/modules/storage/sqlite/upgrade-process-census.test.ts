import { expect, it, vi } from 'vitest';
import { createPassiveStopCensus } from '../../../../packages/core/src/adapters/process/command-process.ts';

it('uses one complete process snapshot for all historical supervisor and group observations', async () => {
  const read = vi.fn(async () => '12 12 S Mon Nov 16 05:52:38 2026 node runner\n13 12 Z Mon Nov 16 05:52:39 2026 (node)\n14 14 S Mon Nov 16 05:52:40 2026 (restricted)\n');
  const census = await createPassiveStopCensus(read);
  expect(await census.readSupervisorRow(12)).toMatchObject({ pid: 12, processGroupId: 12, startTime: 'Mon Nov 16 05:52:38 2026' });
  expect(await census.readSupervisorRow(13)).toBeNull();
  expect(await census.readSupervisorRow(14)).toBeUndefined();
  expect(await census.readSupervisorRow(99)).toBeNull();
  expect(await census.listGroupMembers(12)).toEqual([12, 13]);
  expect(await census.listGroupMembers(99)).toEqual([]);
  expect(read).toHaveBeenCalledTimes(1);
});

it.each(['malformed', '12 12 S invalid date node', '12 12 S Mon Nov 16 05:52:38 2026 node\n12 12 S Mon Nov 16 05:52:38 2026 node'])('retains uncertainty for an incomplete process census: %s', async text => {
  const census = await createPassiveStopCensus(async () => text);
  expect(await census.readSupervisorRow(12)).toBeUndefined();
  expect(await census.listGroupMembers(12)).toBeUndefined();
});
