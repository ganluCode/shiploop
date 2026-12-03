import { expect, it, vi } from 'vitest';
import { createWorkResourceStopVerifier } from '../../../../packages/core/src/application/work-resource-stop.ts';
import type { WorkResourceSnapshot } from '../../../../packages/core/src/ports/work-resources.ts';
import type { CommandProcessIdentity } from '../../../../packages/core/src/ports/command-process.ts';

const processIdentity: CommandProcessIdentity = {
  launchId: '00000000-0000-4000-8000-000000000001',
  pid: 41,
  processGroupId: 41,
  startTime: 'start-1',
};
const identity = {
  projectId: 'project',
  attemptId: 'attempt',
  owner: 'owner',
  hostInstanceId: 'host',
  executionVersion: 7,
};

function snapshot(overrides: Partial<WorkResourceSnapshot> = {}): WorkResourceSnapshot {
  return {
    identity,
    invocationId: 'invocation',
    processIdentity,
    leases: (['global', 'project', 'workspace'] as const).map(resourceKind => ({
      id: resourceKind,
      createdAtUtcMs: 1,
      updatedAtUtcMs: 1,
      revision: 1,
      projectId: 'project',
      resourceKey: resourceKind,
      resourceKind,
      ownerKind: 'attempt' as const,
      owner: 'attempt',
      hostInstanceId: 'host',
      executionVersion: 7,
      state: 'held' as const,
      leaseUntilUtcMs: 10_000,
      processIdentity: { ...processIdentity, schemaVersion: 2 as const },
    })),
    ...overrides,
  };
}

it('仅在同一执行的全部受管进程停止并完成收尾后签发证据', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const recoverStop = vi.fn(async () => { await gate; return { confirmed: true }; });
  const finalize = vi.fn(async () => true);
  const verifier = createWorkResourceStopVerifier({ process: { recoverStop }, finalize });
  const current = snapshot({ managedProcesses: [{
    kind: 'mcp', projectId: 'project', sessionId: 'session', serverId: 'tool', invocationId: 'invocation', executionVersion: 7,
    processIdentity: { ...processIdentity, launchId: '00000000-0000-4000-8000-000000000002', pid: 42, processGroupId: 42 },
  }] });

  const pending = verifier.verify(current);
  await Promise.resolve();
  expect(finalize).not.toHaveBeenCalled();
  release();
  const token = await pending;

  expect(token).not.toBeNull();
  expect(recoverStop).toHaveBeenCalledTimes(2);
  expect(finalize).toHaveBeenCalledWith(current);
  expect(verifier.inspect(token)).toEqual(current);
});

it('停止未确认或收尾失败时保持未释放，不把退出码或日志清理当作停止证明', async () => {
  const recoverStop = vi.fn(async () => ({ confirmed: false }));
  const finalize = vi.fn(async () => true);
  const verifier = createWorkResourceStopVerifier({ process: { recoverStop }, finalize });

  expect(await verifier.verify(snapshot())).toBeNull();
  expect(finalize).not.toHaveBeenCalled();

  const successfulStop = createWorkResourceStopVerifier({
    process: { recoverStop: vi.fn(async () => ({ confirmed: true })) },
    finalize: vi.fn(async () => false),
  });
  expect(await successfulStop.verify(snapshot())).toBeNull();
});

it('拒绝伪造、跨执行、重复进程身份和旧 executionVersion 的停止证据', async () => {
  const verifier = createWorkResourceStopVerifier({
    process: { recoverStop: vi.fn(async () => ({ confirmed: true })) },
    finalize: async () => true,
  });
  const foreign = snapshot({ identity: { ...identity, executionVersion: 8 }, leases: snapshot().leases.map(lease => ({ ...lease, executionVersion: 8 })) });
  const duplicate = snapshot({ verificationProcesses: [processIdentity] });
  const invalidManaged = snapshot({ managedProcesses: [{
    kind: 'mcp', projectId: 'project', sessionId: 'session', serverId: 'tool', invocationId: 'invocation', executionVersion: 6,
    processIdentity: { ...processIdentity, launchId: '00000000-0000-4000-8000-000000000003', pid: 43, processGroupId: 43 },
  }] });

  const foreignToken = await verifier.verify(foreign);
  expect(foreignToken).not.toBeNull();
  expect(verifier.inspect(foreignToken)).not.toEqual(snapshot());
  expect(await verifier.verify(duplicate)).toBeNull();
  expect(await verifier.verify(invalidManaged)).toBeNull();
});

it('证据签发后只接受冻结快照，迟到的现场变化不能解锁释放', async () => {
  const resource = snapshot();
  const verifier = createWorkResourceStopVerifier({
    process: { recoverStop: vi.fn(async () => ({ confirmed: true })) },
    finalize: async () => true,
  });
  const token = await verifier.verify(resource);
  expect(token).not.toBeNull();

  Object.assign(resource.leases[0]!, { state: 'quarantined' });
  expect(verifier.inspect(token)).toEqual(snapshot());
  expect(verifier.inspect(token)).not.toEqual(resource);
});
