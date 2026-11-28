import { expect, it } from 'vitest';
import { sameWorkResourceWriter } from '../../../packages/core/src/application/work-resource-renewal.ts';
import type { WorkResourceSnapshot } from '../../../packages/core/src/ports/work-resources.ts';

const observed: WorkResourceSnapshot = {
  identity: { projectId: 'project', attemptId: 'attempt', owner: 'owner', hostInstanceId: 'host', executionVersion: 1 },
  invocationId: 'invocation', processIdentity: { launchId: 'launch', pid: 123, processGroupId: 123, startTime: 'started' },
  leases: ['global', 'project', 'workspace'].map((kind, index) => ({
    id: String(index), createdAtUtcMs: 1, updatedAtUtcMs: 2, revision: 2, projectId: 'project',
    resourceKey: kind, resourceKind: kind as 'global' | 'project' | 'workspace', ownerKind: 'attempt', owner: 'attempt',
    hostInstanceId: 'host', executionVersion: 1, state: 'held', leaseUntilUtcMs: 100, processIdentity: null,
  })),
};

it('accepts identical snapshots and monotonic renewal without changing ownership', () => {
  const renewed = structuredClone(observed);
  const current = { ...renewed, leases: renewed.leases.map(lease => ({ ...lease, revision: 3, updatedAtUtcMs: 4, leaseUntilUtcMs: 200 })) };
  expect(sameWorkResourceWriter(observed, observed)).toBe(true);
  expect(sameWorkResourceWriter(current, observed)).toBe(true);
  expect(sameWorkResourceWriter(observed, current)).toBe(false);
});

it.each(['owner', 'hostInstanceId', 'executionVersion', 'state', 'resourceKey', 'id', 'processIdentity', 'createdAtUtcMs'])('rejects changed lease %s despite renewal', field => {
  const changed = structuredClone(observed) as any;
  changed.leases[0][field] = 'changed';
  expect(sameWorkResourceWriter(changed, observed)).toBe(false);
});

it.each(['identity', 'invocationId', 'processIdentity', 'managedProcesses', 'verificationProcesses'])('rejects changed writer %s', field => {
  const changed = { ...structuredClone(observed), [field]: 'changed' } as unknown as WorkResourceSnapshot;
  expect(sameWorkResourceWriter(changed, observed)).toBe(false);
});

it('rejects removed, reordered and added leases', () => {
  expect(sameWorkResourceWriter({ ...observed, leases: observed.leases.slice(1) }, observed)).toBe(false);
  expect(sameWorkResourceWriter({ ...observed, leases: [...observed.leases].reverse() }, observed)).toBe(false);
  expect(sameWorkResourceWriter({ ...observed, leases: [...observed.leases, observed.leases[0]] }, observed)).toBe(false);
});
