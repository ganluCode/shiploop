/** Production routing boundary. Registrations are trusted code, never settings/module paths.
 * Native registrations must retain their own executable/security verification. This
 * layer neither advertises unsupported capabilities nor supplies credential material. */
import { createStaticRuntimeRegistry, RuntimeError, stableStringify, validateExecutionConfigurationSnapshot,
  validateHarnessStartup, validateRuntimeExecutionRequest } from 'shiploop-core';
import type { HarnessAdapter, HarnessPreparedExecution, RuntimeExecutionRequest, HarnessStartupAuthorization, HarnessConfigurationV1 } from 'shiploop-core';
import type { WorkRuntimeContext, WorkRuntimeFactory } from 'shiploop-core/assembly';
import { withHarnessCredentialGate } from './harness-credentials.js';
import type { HarnessCredentialDiagnostics } from './harness-credentials.js';

export type ProductionHarnessLaunchSettings = Omit<HarnessConfigurationV1, 'retry' | 'fallback'>;
/** Native launch receives frozen single-request controls; Core-only routing stays in Core. */
export function productionHarnessLaunchSettings(context: WorkRuntimeContext, request: RuntimeExecutionRequest): ProductionHarnessLaunchSettings | undefined {
  const configuration = context.executionConfiguration?.(request);
  if (!configuration) return undefined;
  const frozen = validateExecutionConfigurationSnapshot(configuration);
  if (!frozen.payload.harness) return undefined;
  const { retry: _retry, fallback: _fallback, ...launch } = frozen.payload.harness;
  if (launch.allowedCommands) Object.freeze(launch.allowedCommands);
  return Object.freeze(launch);
}

export interface ProductionHarnessRoute {
  readonly runtimeId: 'pi' | 'codex' | 'claude-cli';
  readonly factory: WorkRuntimeFactory;
  /** Trusted installed command/codemode policy, still bounded by Core request identity. */
  readonly authorization?: (request: RuntimeExecutionRequest) => HarnessStartupAuthorization;
}
const reject = (reason: string): never => { throw new RuntimeError('configuration', reason); };

/** Combines actual trusted factories. No fallback adapter is synthesized for missing
 * Codex/Claude prerequisites. Core keeps retry/fallback, budgets and ownership. */
export function createProductionHarnessFactory(options: {
  readonly routes: readonly ProductionHarnessRoute[];
  readonly credentials: HarnessCredentialDiagnostics;
}): WorkRuntimeFactory {
  const routes = [...options.routes];
  if (!routes.length || new Set(routes.map(r => r.runtimeId)).size !== routes.length
    || routes.some(r => !['pi', 'codex', 'claude-cli'].includes(r.runtimeId) || typeof r.factory !== 'function')) reject('production_harness_routes_invalid');
  const credentials = options.credentials;
  return context => {
    const assemblies = routes.map(route => ({ route, assembly: route.factory(context) }));
    const sourceEntries = assemblies.flatMap(({ route, assembly }) => {
      if (assembly.entries.length !== 1 || assembly.entries[0]?.descriptor.runtimeId !== route.runtimeId) reject('production_harness_registration_mismatch');
      return assembly.entries;
    });
    const registry = createStaticRuntimeRegistry(sourceEntries, context.capabilityCatalog);
    const entries = sourceEntries.map(entry => {
      const actual = registry.resolve(entry.descriptor.runtimeId)!;
      const inherited = actual.harness;
      const route = routes.find(route => route.runtimeId === entry.descriptor.runtimeId)!;
      if (!inherited) return reject('production_harness_adapter_missing');
      const prepared = new WeakMap<HarnessPreparedExecution, { digest: string; input: string }>();
      function check(value: RuntimeExecutionRequest): string {
        const request = validateRuntimeExecutionRequest(value);
        if (request.strategy.runtime !== entry.descriptor.runtimeId) reject('production_harness_runtime_mismatch');
        const selected = context.executionConfiguration?.(request);
        if (!selected) {
          if (request.strategy.runtime !== 'pi') reject('production_harness_configuration_missing');
          return 'legacy-pi';
        }
        const frozen = validateExecutionConfigurationSnapshot(selected);
        const harness = frozen.payload.harness;
        if (!harness) return request.strategy.runtime === 'pi' ? frozen.digest : reject('production_harness_configuration_missing');
        // Authorization is bounded by the already admitted request and frozen policy,
        // never by mutable global/project reads or the host's complete environment.
        const authorization = route.authorization?.(request) ?? { grants: request.permissions.grants,
          isolation: request.permissions.isolation, timeoutMs: request.limits.timeoutMs, codemode: false, allowedCommands: [] };
        if (authorization.isolation !== request.permissions.isolation || authorization.timeoutMs > request.limits.timeoutMs
          || authorization.grants.some(grant => !request.permissions.grants.includes(grant))) reject('production_harness_authorization_expansion');
        const validation = validateHarnessStartup({ strategy: request.strategy, harness, registry,
          capabilityCatalog: context.capabilityCatalog,
          modelAllowlist: { ready: true, models: Object.fromEntries(sourceEntries.map(item => [item.descriptor.runtimeId,
            Object.fromEntries(item.descriptor.providers.map(provider => [provider.providerId, provider.models ?? []]))])) },
          authorization });
        if (!validation.startup.ok) reject(validation.startup.reason);
        if (validation.resolvedRuntime !== request.strategy.runtime) reject('production_harness_runtime_mismatch');
        if (harness.credentialRef !== undefined && harness.credentialRef !== request.strategy.credentialRef) reject('production_harness_credential_mismatch');
        if (harness.sandbox !== undefined && harness.sandbox !== request.permissions.isolation) reject('production_harness_isolation_mismatch');
        return frozen.digest;
      }
      const adapter: HarnessAdapter = {
        async prepare(request) {
          const digest = check(request);
          const input = stableStringify(request);
          const value = await inherited.prepare(request);
          if (stableStringify(value.request) !== input) reject('production_harness_request_drift');
          prepared.set(value, { digest, input });
          return value;
        },
        async start(value) {
          const bound = prepared.get(value);
          if (bound === undefined || bound.digest !== check(value.request) || bound.input !== stableStringify(value.request)) reject('production_harness_configuration_drift');
          prepared.delete(value);
          return inherited.start(value);
        },
      };
      const gated = withHarnessCredentialGate(adapter, credentials);
      // The legacy Pi bridge remains explicit; all routes use the same v2 gate.
      return entry.bridge
        ? { ...entry, bridge: { ...entry.bridge, adapter: gated } }
        : { descriptor: entry.descriptor, adapter: gated, capabilities: entry.capabilities };
    });
    createStaticRuntimeRegistry(entries, context.capabilityCatalog);
    const routeFor = (request: RuntimeExecutionRequest) => assemblies.find(({ route }) => route.runtimeId === request.strategy.runtime)?.assembly
      ?? reject('production_harness_runtime_unregistered');
    const preflight = assemblies.map(({ assembly }) => assembly.inferencePreflight).filter(value => value !== undefined);
    if (preflight.some(value => stableStringify(value.policy ?? null) !== stableStringify(preflight[0]?.policy ?? null))) reject('production_harness_preflight_policy_mismatch');
    const byRuntime = (runtime: string) => assemblies.find(({ route }) => route.runtimeId === runtime)?.assembly;
    return { entries,
      eventIdentityPrefix: request => routeFor(request).eventIdentityPrefix(request),
      prepareRequest: async request => {
        const timeoutMs = productionHarnessLaunchSettings(context, request)?.timeoutMs;
        if (timeoutMs !== undefined && timeoutMs > request.limits.timeoutMs) reject('timeout_expansion');
        const bounded = timeoutMs === undefined ? request : { ...request, limits: { ...request.limits, timeoutMs } };
        return await routeFor(bounded).prepareRequest?.(bounded) ?? bounded;
      },
      ...(preflight.length ? { inferencePreflight: { policy: preflight[0]!.policy,
        select: input => byRuntime(input.strategy.runtime)?.inferencePreflight?.select(input) ?? reject('production_harness_preflight_missing'),
        authorize: (input, signal) => byRuntime(input.strategy.runtime)?.inferencePreflight?.authorize(input, signal) ?? Promise.resolve(false),
        adapter: { isolation: 'inference_only' as const, probe: input => byRuntime(input.strategy.runtime)?.inferencePreflight?.adapter?.probe(input)
          ?? Promise.reject(new RuntimeError('configuration', 'production_harness_preflight_missing')) },
      } } : {}),
      failureRouting: { select: input => byRuntime(input.strategy.runtime)?.failureRouting?.select(input),
        authorize: input => byRuntime(input.strategy.runtime)?.failureRouting?.authorize(input) ?? Promise.resolve(false) },
    };
  };
}
