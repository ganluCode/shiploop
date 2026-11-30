/** Reusable local contract checks with real Core scope/session validation. No durable fixtures. */
import assert from 'node:assert/strict';
import { createRuntimeExecutionService } from '../application/runtime-execution.js';
import { createStaticRuntimeCapabilityCatalog } from '../ports/runtime-capabilities.js';
import { createStaticRuntimeRegistry } from '../ports/runtime-registry.js';
import type { HarnessSession } from '../application/harness-execution.js';
import type { HarnessAdapter, HarnessCapabilities } from '../ports/harness-runtime.js';
import type { RuntimeExecutionRequest, RuntimeExecutionResult } from '../ports/runtime-execution.js';
export interface HarnessContractFixture {
  readonly adapter: HarnessAdapter;
  readonly capabilities: HarnessCapabilities;
  readonly request: RuntimeExecutionRequest;
}
export function createHarnessContractScope(f: HarnessContractFixture) {
  const { runtime, provider, model } = f.request.strategy;
  const configuration = createStaticRuntimeCapabilityCatalog([{ runtimeId: runtime, providers: [{ providerId: provider, models: [model] }] }]);
  const registry = createStaticRuntimeRegistry([{ descriptor: { schemaVersion: 1, runtimeId: runtime, contractVersion: 1,
    adapterVersion: 'local-contract', providers: [{ providerId: provider, models: [model] }], permissionGrants: [], isolationModes: ['trusted_project'] },
    adapter: { async start() { throw new Error('contract fixture must never invoke legacy runtime'); } } }], configuration);
  const service = createRuntimeExecutionService({ configuration, registry });
  return service.createHarnessScope({ runtimeId: runtime, adapter: f.adapter, capabilities: f.capabilities, maxExecutions: 4 });
}
/** Expectations are supplied by each real scenario, including failure/unknown-stop cases. */
export async function checkHarnessContract(f: HarnessContractFixture & {
  afterSend?: (session: HarnessSession) => Promise<void>;
  expected: { terminal: RuntimeExecutionResult['terminal']; exitCode: number | null; stopped: boolean };
}) {
  const scope = createHarnessContractScope(f);
  const [first, replay] = await Promise.all([scope.start(f.request), scope.start(structuredClone(f.request))]);
  assert.equal(first, replay, 'same invocation must share one session');
  await assert.rejects(scope.start({ ...f.request, limits: { ...f.request.limits, maxEvents: f.request.limits.maxEvents + 1 } }),
    (e: unknown) => typeof e === 'object' && e !== null && 'reason' in e && e.reason === 'execution_input_conflict');
  await Promise.all([first.send(), first.send()]);
  const reading = (async () => { const events = []; for await (const event of first.events) events.push(event); return events; })();
  if (f.afterSend) await f.afterSend(first);
  const result = await first.result;
  assert.equal(result.terminal, f.expected.terminal); assert.equal(result.exitCode, f.expected.exitCode);
  assert.equal(await first.result, result, 'result must settle once');
  const stopped = await first.stopped; assert.equal(stopped.confirmed, f.expected.stopped);
  const events = await reading;
  return { result, stopped, events };
}
