/** Claude CLI metadata/preflight only. No executable discovery, SDK, process,
 * credentials, model call, shell or production route registration in this module.
 */
import { isAbsolute, normalize } from 'node:path';
import { HARNESS_VERSION_MAPPING, RuntimeError, stableStringify, validateRuntimeAdapterDescriptor,
  validateRuntimeExecutionRequest } from 'shiploop-core';
import type { HarnessAdapter, HarnessCapabilities } from 'shiploop-core';
import { createSecureHarnessWorkRuntimeFactory } from './secure-harness.js';
import type { SecureHarnessFactoryOptions } from './secure-harness.js';

function freeze<T>(v: T): T {
  if (v && typeof v === 'object') { Object.values(v).forEach(freeze); Object.freeze(v); } return v;
}
/** Current stable CLI inspected via --version/--help on 2026-12-01.
 * Legacy profile remains supported; each invocation still needs actual hook evidence.
 * An exact pin is a compatibility policy, NOT a verified native permission boundary.
 */
export const CLAUDE_CURRENT_CLI_VERSION = '2.1.333';
export const CLAUDE_SUPPORTED_CLI_VERSIONS = Object.freeze(['2.1.119', CLAUDE_CURRENT_CLI_VERSION] as const);
export const CLAUDE_CLI_PROFILE = freeze({
  profileId: 'claude-code-stream-json-2.1.333', profileSchemaVersion: 1, adapterVersion: '0.1.0',
  cliVersionRange: '=2.1.119 || =2.1.333', cliVersion: CLAUDE_CURRENT_CLI_VERSION,
  requiredFlags: ['--print', '--input-format', '--output-format', '--verbose', '--settings', '--setting-sources',
    '--strict-mcp-config', '--mcp-config', '--permission-mode', '--model'],
  input: 'stdin-stream-json', output: 'stdout-stream-json', initialInputDelivery: 'first_send_only',
  preToolUse: { requestFields: ['hook_event_name', 'tool_name', 'tool_input', 'tool_use_id'],
    responseContainer: 'hookSpecificOutput', responseFields: ['hookEventName', 'permissionDecision', 'permissionDecisionReason'],
    observedNativeDecisions: ['allow', 'deny', 'ask', 'defer'], permissionDecisions: ['allow', 'deny', 'ask'], requiredErrorsFailClosed: true },
  terminalResult: 'explicit_result_record_required', nativeValidation: 'not_run',
});
export interface ClaudeCliProbeInput { readonly executable: string; readonly profileId: string }
export type ClaudeCliProbe = (input: Readonly<ClaudeCliProbeInput>) => Promise<unknown>;
const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
function reject(kind: ConstructorParameters<typeof RuntimeError>[0], reason: string): never { throw new RuntimeError(kind, reason); }

/** Explicit controlled metadata only; stderr, free text and arbitrary exit codes
 * never become authentication evidence or leak into error messages.
 */
const failures = freeze({
  authentication_required: ['authentication', 'claude_authentication_required'],
  cli_missing: ['missing_runtime', 'claude_cli_missing'],
  permission_denied: ['permission', 'claude_permission_denied'],
  configuration_invalid: ['configuration', 'claude_configuration_invalid'],
  version_incompatible: ['configuration', 'claude_cli_version_incompatible'],
  protocol_invalid: ['protocol', 'claude_protocol_invalid'],
  process_failed: ['process', 'claude_process_failed'], timeout: ['timeout', 'claude_timeout'],
} as const);
export function mapClaudeCliFailure(value: unknown): RuntimeError {
  const raw = object(value) ? value : {};
  const code = typeof raw.code === 'string' && Object.hasOwn(failures, raw.code) ? raw.code as keyof typeof failures : undefined;
  if (code) { const [kind, reason] = failures[code]; return new RuntimeError(kind, reason); }
  if (raw.spawnCode === 'ENOENT') return new RuntimeError('missing_runtime', 'claude_cli_missing');
  return new RuntimeError('process', typeof raw.exitCode === 'number' && raw.exitCode !== 0 ? 'claude_process_unknown_exit' : 'claude_process_unknown');
}

/** Strict injection boundary; feature declarations and help text alone cannot
 * establish required runtime hook interception or settings isolation.
 */
export function negotiateClaudeCli(value: unknown, expected: { executable: string; versions?: unknown }) {
  if (!isAbsolute(expected.executable) || normalize(expected.executable) !== expected.executable || expected.executable.includes('\0')) reject('configuration', 'claude_executable_invalid');
  if (stableStringify(expected.versions ?? HARNESS_VERSION_MAPPING) !== stableStringify(HARNESS_VERSION_MAPPING)) reject('configuration', 'claude_contract_version_mismatch');
  if (!object(value)) reject('protocol', 'claude_probe_invalid');
  if (value.available === false) reject('missing_runtime', 'claude_cli_missing');
  if (value.available !== true || !['injected', 'native_probe'].includes(value.evidenceKind as string)) reject('protocol', 'claude_probe_invalid');
  if (value.executable !== expected.executable) reject('configuration', 'claude_probe_configuration_mismatch');
  const versionOutput = value.versionOutput;
  const cliVersion = typeof versionOutput === 'string' && versionOutput.length <= 80
    ? CLAUDE_SUPPORTED_CLI_VERSIONS.find(version => versionOutput.trim() === `${version} (Claude Code)`) : undefined;
  if (!cliVersion) reject('configuration', 'claude_cli_version_incompatible');
  if (value.bare !== false || !object(value.preToolUse) || value.preToolUse.available !== true
    || value.preToolUse.blocking !== true || value.preToolUse.errorsFailClosed !== true
    || value.preToolUse.configurationVerified !== true) reject('permission', 'claude_pretooluse_unverified');
  const flags = value.flags;
  if (!Array.isArray(flags) || flags.length > 128 || flags.some(f => typeof f !== 'string' || f.length > 100)
    || new Set(flags).size !== flags.length || CLAUDE_CLI_PROFILE.requiredFlags.some(f => !flags.includes(f))
    || value.inputFormat !== 'stream-json' || value.outputFormat !== 'stream-json' || value.print !== true
    || value.settingsIsolated !== true || value.permissionMode !== 'default') reject('configuration', 'claude_probe_configuration_mismatch');
  if (value.terminalResult !== true) reject('protocol', 'claude_terminal_result_unverified');
  return freeze({ profileId: CLAUDE_CLI_PROFILE.profileId, cliVersion,
    adapterVersion: CLAUDE_CLI_PROFILE.adapterVersion, versions: HARNESS_VERSION_MAPPING,
    capabilities: { conversationResume: 'unverified', executionRecovery: 'unsupported', usage: 'unverified', toolInterception: 'supported' },
    nativeValidation: value.evidenceKind === 'native_probe' ? 'probe_only' : 'not_run' });
}

/** Opt-in wrapper of P09-8's actual secure registration. Its preparation, fixed
 * workspace, environment, tools, start/send, result and stop are not reimplemented.
 * Later Claude tasks supply the protocol connection; nothing is wired by default.
 */
export function createClaudeHarnessWorkRuntimeFactory(options: SecureHarnessFactoryOptions & {
  readonly executable: string; readonly probe: ClaudeCliProbe; readonly versions?: unknown;
}) {
  if (!options || typeof options.probe !== 'function' || typeof options.executable !== 'string'
    || !isAbsolute(options.executable) || normalize(options.executable) !== options.executable || options.executable.includes('\0')) reject('configuration', 'claude_executable_invalid');
  const descriptor = validateRuntimeAdapterDescriptor(options.descriptor);
  if (descriptor.runtimeId !== 'claude-cli' || descriptor.contractVersion !== HARNESS_VERSION_MAPPING.harnessContractVersion
    || descriptor.adapterVersion !== CLAUDE_CLI_PROFILE.adapterVersion || descriptor.sdkVersion !== undefined) reject('configuration', 'claude_contract_version_mismatch');
  if (stableStringify(options.versions ?? HARNESS_VERSION_MAPPING) !== stableStringify(HARNESS_VERSION_MAPPING)) reject('configuration', 'claude_contract_version_mismatch');
  const probe = options.probe, executable = options.executable, configure = options.forRequest;
  const capabilities: HarnessCapabilities = { ...options.capabilities, usage: 'unverified',
    recovery: { conversation: 'unverified', checkpoint: 'unsupported' } };
  const factory = createSecureHarnessWorkRuntimeFactory({ ...options, descriptor, capabilities,
    async forRequest(request, tools) {
      const registration = await configure(request, tools);
      if (registration.native?.kind !== 'claude') reject('configuration', 'claude_probe_configuration_mismatch');
      return registration;
    } });
  async function negotiate() {
    let observed: unknown;
    try { observed = await probe(Object.freeze({ executable, profileId: CLAUDE_CLI_PROFILE.profileId })); }
    catch (error) { throw mapClaudeCliFailure(error); }
    return negotiateClaudeCli(observed, { executable, versions: HARNESS_VERSION_MAPPING });
  }
  return ((context: Parameters<typeof factory>[0]) => {
    const base = factory(context);
    return { ...base, entries: base.entries.map(entry => {
      const inherited = entry.adapter as HarnessAdapter;
      const prepared = new WeakMap<object, string>();
      const adapter: HarnessAdapter = {
        async prepare(value) {
          const request = validateRuntimeExecutionRequest(value);
          const negotiated = await negotiate();
          const result = await inherited.prepare(request);
          prepared.set(result, negotiated.cliVersion); return result;
        },
        async start(value) {
          const version = prepared.get(value);
          if (!version) reject('configuration', 'preparation_handle_invalid');
          const current = await negotiate();
          if (current.cliVersion !== version) reject('configuration', 'claude_probe_configuration_drift');
          return inherited.start(value);
        },
      };
      return { ...entry, adapter };
    }) };
  }) satisfies ReturnType<typeof createSecureHarnessWorkRuntimeFactory>;
}
