import { expect, it } from 'vitest';
import { openF007Fixture } from '../../helpers/planning/p05-1-f007-fixture.ts';
import { createPiRuntimeDescriptor } from '../../../packages/host/src/runtime/pi-adapter.ts';
import { RuntimeError, type RuntimeExecutionRequest } from '../../../packages/core/src/ports/runtime-execution.ts';
import type { WorkRuntimeContext } from '../../../packages/core/src/adapters/work-execution.ts';

it('allows a bound Planner to omit coding configuration while rejecting mismatched execution identities', async () => {
  let request: RuntimeExecutionRequest | undefined;
  let context: WorkRuntimeContext | undefined;
  let failure: unknown;
  let value: unknown = 'not-called';
  const f = await openF007Fixture({ prefix: 'planning-runtime-config-', skipSeedWorkspace: true,
    workRuntimeFactory: current => {
      context = current;
      return { entries: [{
        descriptor: createPiRuntimeDescriptor({ providers: [{ providerId: 'provider', models: ['model'] }], permissionGrants: [], isolationModes: ['trusted_project'] }),
        adapter: { async start(actual: RuntimeExecutionRequest) {
          request = actual;
          try { value = current.executionConfiguration!(actual); } catch (error) { failure = error; }
          throw new RuntimeError('configuration', 'test_probe_complete');
        } },
      }], eventIdentityPrefix: actual => actual.invocationId };
    },
  });
  try {
    await f.core.workExecution.scan();
    await expect.poll(() => value !== 'not-called' || failure !== undefined).toBe(true);
    expect(failure).toBeUndefined();
    expect(value).toBeUndefined();
    expect(request).toBeDefined();
    const actual = request!;
    if (actual.identity.purpose !== 'work') throw new Error('Expected Work runtime identity');
    const workIdentity = actual.identity;
    expect(() => context!.executionConfiguration!({ ...actual, invocationId: 'wrong-invocation' })).toThrow();
    expect(() => context!.executionConfiguration!({ ...actual, executionVersion: actual.executionVersion + 1 })).toThrow();
    expect(() => context!.executionConfiguration!({ ...actual, identity: { ...workIdentity, taskId: 'wrong-task' } })).toThrow();
  } finally { await f.close(); }
});
