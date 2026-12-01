import { assertHarnessRequirements, validateHarnessCapabilities } from 'shiploop-core';
import type { HarnessCapabilities, HarnessPreparedExecution, HarnessCapabilityStatus } from 'shiploop-core';
import { RuntimeError, validateRuntimeExecutionRequest } from 'shiploop-core';
import type { RuntimeRecoveryCapabilities, RuntimeExecutionRequest } from 'shiploop-core';

/** Trusted, externally supplied observations; preparation never probes or launches a process. */
export interface CodexProbe {
  readonly available: boolean;
  readonly version: string | null;
  readonly jsonl: HarnessCapabilityStatus;
  readonly authentication: HarnessCapabilityStatus;
  readonly capabilities: HarnessCapabilities;
}

/** Reviewed CLI profiles; protocol/security capabilities are still checked independently.
 * 0.172.0 is the stable release inspected on 2026-12-01. Retain the legacy profile
 * for existing installations; unknown versions are not automatically trusted.
 */
export const CODEX_CURRENT_CLI_VERSION = '0.172.0';
export const CODEX_SUPPORTED_CLI_VERSIONS = Object.freeze(['0.155.1', CODEX_CURRENT_CLI_VERSION] as const);
export type CodexCliVersion = (typeof CODEX_SUPPORTED_CLI_VERSIONS)[number];
export function isSupportedCodexCliVersion(value: unknown): value is CodexCliVersion {
  return typeof value === 'string' && CODEX_SUPPORTED_CLI_VERSIONS.some(version => version === value);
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
  schemaVersion: 1, version: CODEX_CURRENT_CLI_VERSION, initialInput: 'unverified', events: 'unverified', sandbox: 'unverified',
  authentication: { localLogin: 'unverified', environment: 'unverified', plugin: 'unverified' },
  cancel: 'unverified', stop: 'unverified', usage: 'unverified',
  recovery: { conversation: 'unverified', checkpoint: 'unsupported' },
} as const);

/** Core catalog boundary. Offline scripts do not establish production recovery evidence. */
export const CODEX_RECOVERY_CAPABILITIES: RuntimeRecoveryCapabilities = freeze({
  schemaVersion: 1, runtimeId: 'codex', adapterVersion: '1.0.0', sdkVersion: CODEX_CURRENT_CLI_VERSION,
  nativeFormats: [{ format: 'codex-rollout', versions: ['0.155.1'] }],
  limits: ['native_archive_and_event_identity_profile_unverified'],
  capabilities: {
    nativeHistory: { status: 'unverified', limits: ['trusted_format_parser_required'] },
    conversationResume: { status: 'unverified', limits: ['resume_security_and_incremental_boundary_require_P09_13'] },
    executionRecovery: { status: 'unsupported', limits: ['no_tool_side_effect_checkpoint_replay'] },
    modelSwitchOnResume: { status: 'unsupported', limits: ['provider_and_model_must_match'] },
    nativeFork: { status: 'unverified', limits: ['exclusive_native_writer_required'] },
  },
});

/** Reviewed profiles only; version admission never substitutes for capability evidence. */
export function createCodexPreflight(probe: CodexProbe): { prepare(request: RuntimeExecutionRequest): HarnessPreparedExecution } {
  const available = probe.available;
  const version = probe.version;
  const jsonl = probe.jsonl;
  const authentication = probe.authentication;
  const capabilities = freeze(validateHarnessCapabilities(probe.capabilities));
  return { prepare(request) {
    if (!available) throw new RuntimeError('missing_runtime', 'codex_cli_missing');
    if (version === null) throw new RuntimeError('configuration', 'codex_version_unknown');
    if (!isSupportedCodexCliVersion(version)) throw new RuntimeError('configuration', 'codex_version_incompatible');
    if (jsonl !== 'supported') throw new RuntimeError('configuration', 'required_capability_unavailable');
    if (authentication !== 'supported') throw new RuntimeError('authentication', 'codex_authentication_unavailable');
    const validated = validateRuntimeExecutionRequest(request);
    assertHarnessRequirements(validated, capabilities);
    return freeze({ request: structuredClone(validated), capabilities });
  } };
}
