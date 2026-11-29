/** Trusted, process-local preparation. No filesystem, environment, SDK or process access. */
import { createHash } from 'node:crypto';
import { isAbsolute, normalize } from 'node:path';
import { stableStringify } from '../ports/feature-plan.js';
import { RuntimeError, validateRuntimeExecutionRequest } from '../ports/runtime-execution.js';
import type { RuntimeExecutionRequest } from '../ports/runtime-execution.js';
import { assertHarnessRequirements, validateHarnessCapabilities } from '../ports/harness-runtime.js';
import type { HarnessCapabilities, HarnessPreparedExecution } from '../ports/harness-runtime.js';
import { isPlainObject } from '../ports/validation.js';

/** Only trusted adapter assembly receives this value; never serialize it to recording/logs. */
export interface HarnessPrivateContext {
  readonly prompt: string;
  readonly inputManifest: string;
  /** Resolver must authorize the canonical directory within the granted workspace. */
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
}
export interface HarnessPreparationOptions {
  readonly capabilities: HarnessCapabilities;
  /** Exact required allowlist, copied at construction. Empty means no environment. */
  readonly environmentNames: readonly string[];
  /**
   * Trusted injection, scoped to the approved Attempt/workspace/input reader.
   * Must check current authority, project, input version/digest and realpath containment;
   * must not start models/tools or inherit the Host environment. Echo the resolved
   * request identity so stale/foreign resolution cannot be used with this request.
   */
  readonly resolve: (request: RuntimeExecutionRequest) => Promise<HarnessPrivateContext & { readonly request: unknown }>;
}
export interface HarnessPreparation {
  prepare(request: unknown): Promise<HarnessPreparedExecution>;
  /** Adapter start must supply the current authorized request, not an unverified echo. */
  context(prepared: HarnessPreparedExecution, currentRequest: unknown): Readonly<HarnessPrivateContext>;
  invalidate(prepared: HarnessPreparedExecution): void;
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function reject(reason: string): never { throw new RuntimeError('configuration', reason); }
function approvedRequest(value: unknown): RuntimeExecutionRequest {
  const request = validateRuntimeExecutionRequest(value);
  if ([request.prompt, request.inputManifest].some(ref => ref.projectId !== request.projectId)) {
    reject('preparation_input_cross_project');
  }
  return freeze(request);
}
const MAX_INPUT_BYTES = 1_048_576;
const MAX_ENV_BYTES = 262_144;
function body(value: unknown, ref: RuntimeExecutionRequest['prompt']): string {
  if (typeof value !== 'string' || ref.sizeBytes > MAX_INPUT_BYTES || Buffer.byteLength(value) > MAX_INPUT_BYTES
    || Buffer.byteLength(value) !== ref.sizeBytes || createHash('sha256').update(value).digest('hex') !== ref.contentHash) {
    reject('preparation_input_corrupt');
  }
  return value;
}

/**
 * Public prepared values contain only validated snapshots. Private resolved values live
 * in a WeakMap bound to the exact handle and this preparation scope. No durable claim,
 * recovery selection or resource release is performed here.
 */
export function createHarnessPreparation(options: HarnessPreparationOptions): HarnessPreparation {
  const capabilities = freeze(validateHarnessCapabilities(options.capabilities));
  if (!Array.isArray(options.environmentNames) || options.environmentNames.length > 64
    || options.environmentNames.some(name => typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name))
    || new Set(options.environmentNames).size !== options.environmentNames.length || typeof options.resolve !== 'function') {
    reject('preparation_configuration_invalid');
  }
  const names = [...options.environmentNames];
  const resolve = options.resolve;
  const contexts = new WeakMap<HarnessPreparedExecution, { input: string; context: Readonly<HarnessPrivateContext> }>();
  return {
    async prepare(value) {
      const request = approvedRequest(value);
      assertHarnessRequirements(request, capabilities);
      let resolved: Awaited<ReturnType<typeof resolve>>;
      try { resolved = await resolve(request); }
      // Resolver errors may contain credentials, owner tokens or database paths.
      catch { reject('preparation_resolution_failed'); }
      if (!isPlainObject(resolved)) reject('preparation_resolution_invalid');
      try {
        if (stableStringify(approvedRequest(resolved.request)) !== stableStringify(request)) reject('preparation_identity_drift');
      } catch { reject('preparation_identity_drift'); }
      const prompt = body(resolved.prompt, request.prompt);
      const inputManifest = body(resolved.inputManifest, request.inputManifest);
      if (typeof resolved.cwd !== 'string' || resolved.cwd.length > 4096 || resolved.cwd.includes('\0')
        || !isAbsolute(resolved.cwd) || normalize(resolved.cwd) !== resolved.cwd) reject('preparation_workspace_invalid');
      const raw = resolved.environment;
      if (!isPlainObject(raw) || Object.keys(raw).length !== names.length
        || Object.keys(raw).some(name => !names.includes(name))) reject('preparation_environment_invalid');
      const environment: Record<string, string> = Object.create(null);
      let totalBytes = 0;
      for (const name of names) {
        const entry = raw[name];
        if (typeof entry !== 'string' || entry.includes('\0') || Buffer.byteLength(entry) > 65_536) reject('preparation_environment_invalid');
        totalBytes += Buffer.byteLength(name) + Buffer.byteLength(entry);
        if (totalBytes > MAX_ENV_BYTES) reject('preparation_environment_invalid');
        environment[name] = entry;
      }
      const prepared = freeze({ request, capabilities });
      const context = freeze({ prompt, inputManifest, cwd: resolved.cwd, environment });
      contexts.set(prepared, { input: stableStringify(request), context });
      return prepared;
    },
    context(prepared, currentRequest) {
      const entry = contexts.get(prepared);
      if (!entry) reject('preparation_handle_invalid');
      try {
        if (stableStringify(approvedRequest(currentRequest)) !== entry.input) reject('preparation_identity_drift');
      } catch { reject('preparation_identity_drift'); }
      return entry.context;
    },
    invalidate(prepared) { contexts.delete(prepared); },
  };
}
