/** Opt-in private launch preparation; no discovery, spawning, config writes or credential copies. */
import { isAbsolute, normalize } from 'node:path';
import { createHarnessPreparation, RuntimeError, stableStringify } from 'shiploop-core';
import type { HarnessPreparationOptions, HarnessPreparedExecution, HarnessPrivateContext, RuntimeExecutionRequest,
  CommandProcessRequest, HarnessCommandController } from 'shiploop-core';
import { createCodexPreflight } from './codex-capabilities.js';
import type { CodexProbe } from './codex-capabilities.js';
import { createNativeSecurityProjection } from './native-security.js';
import type { NativeSecurityCapabilities, NativeCommandRestriction, NativeSecurityConfiguration } from './native-security.js';

/** Metadata only. The trusted verifier must inspect the actual executable/version configuration.
 * Echoing this value is sufficient only in in-memory tests, never as production evidence.
 */
export interface CodexNativeBinding {
  readonly executable: string;
  readonly executableIdentity: string;
  readonly version: '0.155.1';
  readonly argv: readonly string[];
  readonly strategy: RuntimeExecutionRequest['strategy'];
  readonly security: NativeSecurityConfiguration;
  readonly authentication: NonNullable<RuntimeExecutionRequest['workAccess']>['authentication'];
  readonly resources: NonNullable<RuntimeExecutionRequest['workAccess']>['resources'];
  readonly environmentNames: readonly string[];
}
export interface CodexPreparationOptions {
  readonly executable: string;
  readonly executableIdentity: string;
  readonly probe: CodexProbe;
  readonly workspace: NonNullable<HarnessPreparationOptions['workspace']>;
  readonly environmentPolicy: NonNullable<HarnessPreparationOptions['environmentPolicy']>;
  /** Existing trusted immutable-input reader. Arbitrary model paths are never accepted. */
  readonly resolve: HarnessPreparationOptions['resolve'];
  readonly native: {
    readonly capabilities: NativeSecurityCapabilities;
    readonly allowedCommands: readonly NativeCommandRestriction[];
    readonly controller: HarnessCommandController;
  };
  /** Must verify config/MCP/plugins/rules isolation and authorized auth source independently.
   * Unsupported separation or command interception must reject. No writes during prepare.
   */
  readonly verifyNative: (binding: Readonly<CodexNativeBinding>) => Promise<{
    readonly binding: unknown;
    readonly hookLoaded: boolean;
    readonly configurationIsolated: boolean;
    readonly authenticationBound: boolean;
  }>;
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
const reject = (reason: string): never => { throw new RuntimeError('configuration', reason); };
/** Uses P09-8 authorization, workspace, digest and environment assembly unchanged.
 * Call command immediately before passing its private result to the supervised launcher.
 * This preparation object owns no processes/resources and never reports stop or release.
 */
export function createCodexPreparation(options: CodexPreparationOptions) {
  const executable = options.executable, executableIdentity = options.executableIdentity;
  if (typeof executable !== 'string' || !isAbsolute(executable) || normalize(executable) !== executable
    || executable.includes('\0') || executable.length > 4096 || typeof executableIdentity !== 'string'
    || !executableIdentity || executableIdentity.length > 256 || typeof options.verifyNative !== 'function'
    || !options.workspace || !options.environmentPolicy || !options.native) reject('codex_preparation_invalid');
  const preflight = createCodexPreflight(options.probe);
  const capabilities = freeze(structuredClone(options.probe.capabilities));
  const native = { capabilities: freeze(structuredClone(options.native.capabilities)),
    allowedCommands: freeze(structuredClone(options.native.allowedCommands)), controller: options.native.controller };
  const verifyNative = options.verifyNative;
  const preparation = createHarnessPreparation({ capabilities, workspace: options.workspace,
    environmentPolicy: options.environmentPolicy, environmentNames: [], resolve: options.resolve });
  const owned = new WeakSet<HarnessPreparedExecution>();

  function command(prepared: HarnessPreparedExecution, context: Readonly<HarnessPrivateContext>): CommandProcessRequest {
    const r = prepared.request;
    // Only the help-inspected new-execution profile. No resume, extra writable roots,
    // arbitrary config/args, full-auto or sandbox/approval bypass fallback.
    if (r.strategy.runtime !== 'codex' || r.recovery.mode !== 'new'
      || !['trusted_project', 'read_only'].includes(r.permissions.isolation)
      || !r.workAccess || r.workAccess.authentication.status !== 'ready') reject('codex_profile_unavailable');
    const argv = Object.freeze([executable, 'exec', '--json', '--ignore-user-config', '--sandbox',
      r.permissions.isolation === 'read_only' ? 'read-only' : 'workspace-write', '--model', r.strategy.model, '-C', context.cwd, '-']);
    const environment = Object.freeze({ ...context.environment });
    const stdin = new TextEncoder().encode(context.prompt);
    if (Buffer.byteLength(JSON.stringify({ argv, cwd: context.cwd, environment })) + stdin.byteLength > 65536) reject('codex_process_input_limit');
    if (r.limits.maxOutputBytes > 8388608 || r.limits.timeoutMs > 86400000) reject('codex_process_limit');
    return Object.freeze({ argv, cwd: context.cwd, environment, stdin, timeoutMs: r.limits.timeoutMs,
      maxInputBytes: 65536, maxOutputBytes: r.limits.maxOutputBytes });
  }
  async function check(prepared: HarnessPreparedExecution, currentRequest: unknown): Promise<CommandProcessRequest> {
    const context = await preparation.revalidate(prepared, currentRequest);
    const value = command(prepared, context), r = prepared.request;
    const projection = createNativeSecurityProjection({ kind: 'codex', request: r, cwd: context.cwd, ...native });
    const binding: CodexNativeBinding = freeze({ executable, executableIdentity, version: '0.155.1', argv: value.argv,
      security: projection.configuration, strategy: structuredClone(r.strategy), authentication: structuredClone(r.workAccess!.authentication),
      resources: structuredClone(r.workAccess!.resources), environmentNames: Object.keys(value.environment).sort() });
    try {
      const evidence = await verifyNative(binding);
      if (!evidence || evidence.configurationIsolated !== true || evidence.authenticationBound !== true
        || stableStringify(evidence.binding) !== stableStringify(binding)) throw Error();
      projection.verify((evidence.binding as CodexNativeBinding).security, evidence);
    } catch { throw new RuntimeError('permission', 'codex_native_not_verified'); }
    // Recheck revocation and directory identity after asynchronous native inspection.
    await preparation.revalidate(prepared, currentRequest);
    return value;
  }
  return {
    async prepare(request: RuntimeExecutionRequest): Promise<HarnessPreparedExecution> {
      preflight.prepare(request);
      const prepared = await preparation.prepare(request);
      try { await check(prepared, prepared.request); owned.add(prepared); return prepared; }
      catch (error) { preparation.invalidate(prepared); throw error; }
    },
    async command(prepared: HarnessPreparedExecution, currentRequest: unknown): Promise<CommandProcessRequest> {
      if (!owned.has(prepared)) reject('preparation_handle_invalid');
      try { return await check(prepared, currentRequest); }
      catch (error) { owned.delete(prepared); preparation.invalidate(prepared); throw error; }
    },
    invalidate(prepared: HarnessPreparedExecution): void { owned.delete(prepared); preparation.invalidate(prepared); },
  };
}
