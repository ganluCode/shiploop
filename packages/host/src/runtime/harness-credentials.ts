/** Host-only local credential status port. No secrets, discovery, login, refresh or inference. */
import { resolveRuntimeInput, RuntimeError } from 'shiploop-core';
import type { RuntimeRegistry, WorkAuthenticationState } from 'shiploop-core';

export interface HarnessCredentialSelection {
  readonly projectId: string;
  readonly runtime: string;
  readonly provider: string;
  readonly credentialRef?: string;
}
export interface HarnessCredentialSource {
  readonly projectId: string;
  /** Canonical adapter identity, never the user-facing alias. */
  readonly runtime: string;
  readonly provider: string;
  readonly credentialRef: string;
  readonly revoked?: boolean;
  readonly expiresAtUtcMs?: number;
  /** Reuses WorkAuthenticationSource.inspect; Host closures retain all credential bytes.
   * Must honor signal. No inference, refresh, interactive login or global fallback. */
  inspect(input: { readonly nowUtcMs: number; readonly signal: AbortSignal }): Promise<WorkAuthenticationState | 'rejected' | 'not_checked' | 'unknown'>;
}
export type HarnessCredentialState = 'ready' | 'reference_missing' | 'invalid_reference' | 'invalid_selection'
  | 'source_missing' | 'binding_mismatch' | 'unknown_runtime' | 'authentication_missing'
  | 'expired' | 'revoked' | 'authentication_rejected' | 'not_checked' | 'unknown';
export interface HarnessCredentialDiagnosis {
  readonly schemaVersion: 1;
  readonly state: HarnessCredentialState;
  /** A current local observation, never a reusable grant or proof of remote availability. */
  readonly canStart: boolean;
  readonly inference: 'not_checked';
}
export interface HarnessCredentialDiagnostics {
  inspect(selection: HarnessCredentialSelection): Promise<HarnessCredentialDiagnosis>;
  /** Always checks again; callers must invoke at the actual startup boundary. */
  assertReady(selection: HarnessCredentialSelection): Promise<void>;
}
const diagnosis = (state: HarnessCredentialState): HarnessCredentialDiagnosis => Object.freeze({
  schemaVersion: 1, state, canStart: state === 'ready', inference: 'not_checked',
});
const safeToken = (value: unknown): boolean => typeof value === 'string' && value.length > 0 && value.length <= 256
  && /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(value) && !/^(sk-|Bearer|gh[pousr]_)/i.test(value);
function reference(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 256 || /[\s\u0000-\u001f\u007f]/.test(value)) return false;
  if (safeToken(value)) return true;
  // This is an opaque registered identifier, never a URL to fetch or a filesystem path.
  return /^credential:\/\/[a-zA-Z0-9][a-zA-Z0-9._-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]*)+$/.test(value)
    && !value.includes('..');
}
export function createHarnessCredentialDiagnostics(options: {
  readonly registry: RuntimeRegistry;
  /** Trusted Host registration lookup scoped by project/ref; cannot auto-discover a source. */
  readonly resolve: (key: { readonly projectId: string; readonly credentialRef: string }) => Promise<HarnessCredentialSource | undefined>;
  readonly nowUtcMs?: () => number;
  readonly timeoutMs?: number;
}): HarnessCredentialDiagnostics {
  const timeoutMs = options.timeoutMs ?? 5000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) throw new Error('credential_diagnostic_timeout_invalid');
  const now = options.nowUtcMs ?? Date.now;
  async function inspect(input: HarnessCredentialSelection): Promise<HarnessCredentialDiagnosis> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async (): Promise<HarnessCredentialDiagnosis> => {
      if (!input || !safeToken(input.projectId) || !safeToken(input.runtime) || !safeToken(input.provider)) return diagnosis('invalid_selection');
      const selection = Object.freeze({ ...input });
      if (selection.credentialRef === undefined || selection.credentialRef === '') return diagnosis('reference_missing');
      if (!reference(selection.credentialRef)) return diagnosis('invalid_reference');
      let runtime: string;
      try { runtime = resolveRuntimeInput(selection.runtime, options.registry).resolvedRuntime; }
      catch { return diagnosis('unknown_runtime'); }
      if (!options.registry.resolve(runtime)?.descriptor.providers.some(p => p.providerId === selection.provider)) return diagnosis('binding_mismatch');
      const key = Object.freeze({ projectId: selection.projectId, credentialRef: selection.credentialRef });
      const binding = (source: HarnessCredentialSource | undefined): HarnessCredentialState | null => {
        if (!source) return 'source_missing';
        if (source.projectId !== selection.projectId || source.runtime !== runtime || source.provider !== selection.provider
          || source.credentialRef !== selection.credentialRef) return 'binding_mismatch';
        if (source.revoked === true) return 'revoked';
        if (source.revoked !== undefined && typeof source.revoked !== 'boolean') return 'unknown';
        const at = now();
        if (!Number.isSafeInteger(at) || at < 0) return 'unknown';
        if (source.expiresAtUtcMs !== undefined && (!Number.isSafeInteger(source.expiresAtUtcMs) || source.expiresAtUtcMs < 0)) return 'unknown';
        if (source.expiresAtUtcMs !== undefined && source.expiresAtUtcMs <= at) return 'expired';
        return null;
      };
      const source = await options.resolve(key);
      controller.signal.throwIfAborted();
      const invalid = binding(source);
      if (invalid !== null) return diagnosis(invalid);
      const state = await source!.inspect({ nowUtcMs: now(), signal: controller.signal });
      controller.signal.throwIfAborted();
      if (state !== 'ready') {
        const states: Record<string, HarnessCredentialState> = { missing: 'authentication_missing', expired: 'expired',
          revoked: 'revoked', invalid: 'authentication_rejected', rejected: 'authentication_rejected', not_checked: 'not_checked', unknown: 'unknown' };
        return diagnosis(typeof state === 'string' && Object.hasOwn(states, state) ? states[state]! : 'unknown');
      }
      // Check the trusted binding once more after source I/O; no ready cache survives revocation.
      const latest = await options.resolve(key);
      controller.signal.throwIfAborted();
      return diagnosis(binding(latest) ?? 'ready');
    };
    try {
      return await Promise.race([check(), new Promise<HarnessCredentialDiagnosis>(resolve => {
        timer = setTimeout(() => { controller.abort(); resolve(diagnosis('not_checked')); }, timeoutMs);
      })]);
    } catch { return diagnosis('unknown'); }
    finally { if (timer !== undefined) clearTimeout(timer); }
  }
  return Object.freeze({ inspect, async assertReady(selection: HarnessCredentialSelection) {
    const result = await inspect(selection);
    if (!result.canStart) throw new RuntimeError('authentication', `credential_${result.state}`);
  } });
}

/** Explicit trusted lifecycle wrapper; does not register or activate a production route. */
export function withHarnessCredentialGate(adapter: import('shiploop-core').HarnessAdapter,
  diagnostics: HarnessCredentialDiagnostics): import('shiploop-core').HarnessAdapter {
  const preparations = new WeakMap<import('shiploop-core').HarnessPreparedExecution, HarnessCredentialSelection>();
  const selection = (request: import('shiploop-core').RuntimeExecutionRequest): HarnessCredentialSelection => ({
    projectId: request.projectId, runtime: request.strategy.runtime, provider: request.strategy.provider,
    credentialRef: request.strategy.credentialRef,
  });
  return Object.freeze({
    async prepare(request: import('shiploop-core').RuntimeExecutionRequest) {
      const selected = Object.freeze(selection(request));
      await diagnostics.assertReady(selected);
      const prepared = await adapter.prepare(request);
      const actual = selection(prepared.request);
      if (actual.projectId !== selected.projectId || actual.runtime !== selected.runtime
        || actual.provider !== selected.provider || actual.credentialRef !== selected.credentialRef) {
        throw new RuntimeError('authentication', 'credential_preparation_unbound');
      }
      preparations.set(prepared, selected);
      return prepared;
    },
    async start(prepared: import('shiploop-core').HarnessPreparedExecution) {
      const selected = preparations.get(prepared);
      if (!selected) throw new RuntimeError('authentication', 'credential_preparation_unbound');
      const actual = selection(prepared.request);
      if (actual.projectId !== selected.projectId || actual.runtime !== selected.runtime
        || actual.provider !== selected.provider || actual.credentialRef !== selected.credentialRef) {
        throw new RuntimeError('authentication', 'credential_preparation_unbound');
      }
      preparations.delete(prepared);
      await diagnostics.assertReady(selected);
      return adapter.start(prepared);
    },
  });
}
