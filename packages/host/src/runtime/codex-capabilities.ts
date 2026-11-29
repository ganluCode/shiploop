import { assertHarnessRequirements, validateHarnessCapabilities } from '../../../core/src/ports/harness-runtime.js';
import type { HarnessCapabilities, HarnessPreparedExecution, HarnessCapabilityStatus } from '../../../core/src/ports/harness-runtime.js';
import { RuntimeError, validateRuntimeExecutionRequest } from '../../../core/src/ports/runtime-execution.js';
import type { RuntimeExecutionRequest } from '../../../core/src/ports/runtime-execution.js';

/** Trusted, externally supplied observations; preparation never probes or launches a process. */
export interface CodexProbe {
  readonly available: boolean;
  readonly version: string | null;
  readonly jsonl: HarnessCapabilityStatus;
  readonly authentication: HarnessCapabilityStatus;
  readonly capabilities: HarnessCapabilities;
}

/** No runtime behavior has been verified by a model invocation in this task. */
export const CODEX_UNVERIFIED_CAPABILITIES: HarnessCapabilities = Object.freeze({
  initialInput: 'unverified', cancel: 'unverified', stop: 'unverified', usage: 'unverified',
  permissions: Object.freeze({}), isolation: Object.freeze({}),
  recovery: Object.freeze({ conversation: 'unverified', checkpoint: 'unsupported' }),
});

function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export const CODEX_PROTOCOL_CAPABILITIES = freeze({
  schemaVersion: 1, version: '0.155.1', initialInput: 'unverified', events: 'unverified', sandbox: 'unverified',
  authentication: { localLogin: 'unverified', environment: 'unverified', plugin: 'unverified' },
  cancel: 'unverified', stop: 'unverified', usage: 'unverified',
  recovery: { conversation: 'unverified', checkpoint: 'unsupported' },
} as const);

/** Exact help-inspected version only; other versions require a separate compatibility review. */
export function createCodexPreflight(probe: CodexProbe): { prepare(request: RuntimeExecutionRequest): HarnessPreparedExecution } {
  const available = probe.available;
  const version = probe.version;
  const jsonl = probe.jsonl;
  const authentication = probe.authentication;
  const capabilities = freeze(validateHarnessCapabilities(probe.capabilities));
  return { prepare(request) {
    if (!available) throw new RuntimeError('missing_runtime', 'codex_cli_missing');
    if (version === null) throw new RuntimeError('configuration', 'codex_version_unknown');
    if (version !== '0.155.1') throw new RuntimeError('configuration', 'codex_version_incompatible');
    if (jsonl !== 'supported') throw new RuntimeError('configuration', 'required_capability_unavailable');
    if (authentication !== 'supported') throw new RuntimeError('authentication', 'codex_authentication_unavailable');
    const validated = validateRuntimeExecutionRequest(request);
    assertHarnessRequirements(validated, capabilities);
    return freeze({ request: structuredClone(validated), capabilities });
  } };
}
