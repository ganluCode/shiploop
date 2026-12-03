/** Test wrappers replace v1 start(); their explicit Harness bridge must bind that wrapper. */
import { createLegacyHarnessBridge } from '../../packages/core/src/application/legacy-harness-bridge.ts';
import type { RuntimeAdapter } from '../../packages/core/src/ports/runtime-execution.ts';
import type { RuntimeRegistryEntry } from '../../packages/core/src/ports/runtime-registry.ts';

export function rebindTestRuntimeEntry(entry: RuntimeRegistryEntry<RuntimeAdapter>): RuntimeRegistryEntry<RuntimeAdapter> {
  if (!entry.bridge) return entry;
  if (entry.descriptor.contractVersion !== 1 || !entry.capabilities) throw new Error('invalid_test_legacy_registration');
  return { ...entry, bridge: createLegacyHarnessBridge({ source: entry.adapter, capabilities: entry.capabilities }) };
}
