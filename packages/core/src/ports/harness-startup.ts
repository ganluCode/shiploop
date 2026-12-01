import type { RuntimeCapabilityCatalog } from './runtime-capabilities.js';
import { validateRuntimeStrategyCapabilities } from './runtime-capabilities.js';
import type { RuntimeRegistry } from './runtime-registry.js';
import { resolveRuntimeInput } from './runtime-registry.js';
import { validateHarnessConfiguration, type HarnessConfigurationV1, type RuntimeStrategyV1 } from './settings-schema.js';
import type { ValidationContext } from './validation.js';

export interface HarnessModelAllowlist {
  readonly ready: boolean;
  readonly models: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;
}

export interface HarnessStartupAuthorization {
  readonly grants: readonly string[];
  readonly isolation: string;
  readonly timeoutMs: number;
  readonly toolTimeoutMs?: number;
  readonly codemode: boolean;
  readonly allowedCommands: readonly string[];
}

export interface HarnessStartupInput {
  readonly strategy: RuntimeStrategyV1;
  readonly harness: unknown;
  readonly registry: RuntimeRegistry;
  readonly capabilityCatalog: RuntimeCapabilityCatalog;
  readonly modelAllowlist: HarnessModelAllowlist;
  readonly authorization: HarnessStartupAuthorization;
}

export interface HarnessValidationError {
  readonly ok: false;
  readonly field: string;
  readonly scope: 'structure' | 'compatibility' | 'startup';
  readonly reason: string;
}
export interface HarnessValidationSuccess<T = unknown> { readonly ok: true; readonly value: T }
export type HarnessValidation<T = unknown> = HarnessValidationSuccess<T> | HarnessValidationError;

export interface HarnessStartupValidation {
  readonly structure: HarnessValidation<HarnessConfigurationV1>;
  readonly compatibility: HarnessValidation<{ readonly runtime: string; readonly strategy: RuntimeStrategyV1 }>;
  readonly startup: HarnessValidation<{ readonly runtime: string; readonly strategy: RuntimeStrategyV1 }>;
  readonly resolvedRuntime?: string;
}

const CONTEXT: ValidationContext = { operation: 'HarnessStartup.validate' };
const failure = (scope: HarnessValidationError['scope'], field: string, reason: string): HarnessValidationError => ({
  ok: false, field, scope, reason,
});

function errorReason(error: unknown): string {
  const details = error && typeof error === 'object' && 'details' in error
    ? (error as { details?: { reason?: unknown } }).details?.reason : undefined;
  return typeof details === 'string' ? details : 'invalid_configuration';
}

function hasAll(allowed: readonly string[], requested: readonly string[]): boolean {
  const set = new Set(allowed);
  return requested.every(value => set.has(value));
}

/**
 * F-005 启动前门禁。三个结果分别代表结构、可信能力兼容和 Core 授权启动；
 * 本函数只消费可信注入的目录/注册表和已绑定授权，不调用适配器、不启动进程。
 */
export function validateHarnessStartup(input: HarnessStartupInput): HarnessStartupValidation {
  let harness: HarnessConfigurationV1;
  try {
    harness = validateHarnessConfiguration(input.harness, CONTEXT, 'harness');
  } catch (error) {
    return {
      structure: failure('structure', 'harness', errorReason(error)),
      compatibility: failure('compatibility', 'harness.runtime', 'structure_invalid'),
      startup: failure('startup', 'harness', 'structure_invalid'),
    };
  }

  let resolvedRuntime: string;
  try {
    resolvedRuntime = resolveRuntimeInput(harness.runtime, input.registry).resolvedRuntime;
  } catch {
    return {
      structure: { ok: true, value: harness },
      compatibility: failure('compatibility', 'harness.runtime', 'unknown_runtime'),
      startup: failure('startup', 'harness.runtime', 'compatibility_not_verified'),
    };
  }
  const strategy: RuntimeStrategyV1 = { ...input.strategy, runtime: resolvedRuntime };
  const structure: HarnessValidation<HarnessConfigurationV1> = { ok: true, value: harness };
  try {
    validateRuntimeStrategyCapabilities(strategy, input.capabilityCatalog, CONTEXT, 'strategy');
    for (const [index, fallback] of (harness.fallback?.strategies ?? []).entries()) {
      const fallbackRuntime = resolveRuntimeInput(fallback.runtime, input.registry).resolvedRuntime;
      validateRuntimeStrategyCapabilities({ ...fallback, runtime: fallbackRuntime }, input.capabilityCatalog, CONTEXT, `harness.fallback.strategies[${index}]`);
    }
  } catch (error) {
    const details = error && typeof error === 'object' && 'details' in error
      ? (error as { details?: { field?: string; reason?: string } }).details : undefined;
    return {
      structure,
      compatibility: failure('compatibility', details?.field ?? 'strategy', details?.reason ?? 'incompatible_provider'),
      startup: failure('startup', 'strategy', 'compatibility_not_verified'),
      resolvedRuntime,
    };
  }
  const entry = input.registry.resolve(resolvedRuntime);
  if (!entry) return { structure, compatibility: failure('compatibility', 'harness.runtime', 'unknown_runtime'), startup: failure('startup', 'harness.runtime', 'compatibility_not_verified'), resolvedRuntime };
  if (harness.provider !== undefined && harness.provider !== strategy.provider) {
    return { structure, compatibility: failure('compatibility', 'harness.provider', 'provider_mismatch'), startup: failure('startup', 'harness.provider', 'compatibility_not_verified'), resolvedRuntime };
  }
  if (harness.model !== undefined && harness.model !== strategy.model) {
    return { structure, compatibility: failure('compatibility', 'harness.model', 'model_mismatch'), startup: failure('startup', 'harness.model', 'compatibility_not_verified'), resolvedRuntime };
  }
  const compatibility: HarnessValidation<{ runtime: string; strategy: RuntimeStrategyV1 }> = { ok: true, value: { runtime: resolvedRuntime, strategy } };

  if (!input.modelAllowlist.ready) return { structure, compatibility, startup: failure('startup', 'modelAllowlist', 'model_allowlist_unready'), resolvedRuntime };
  const models = input.modelAllowlist.models[resolvedRuntime]?.[strategy.provider];
  if (!models?.includes(strategy.model)) return { structure, compatibility, startup: failure('startup', 'strategy.model', 'model_not_allowlisted'), resolvedRuntime };
  for (const [index, fallback] of (harness.fallback?.strategies ?? []).entries()) {
    const fallbackRuntime = resolveRuntimeInput(fallback.runtime, input.registry).resolvedRuntime;
    const fallbackModels = input.modelAllowlist.models[fallbackRuntime]?.[fallback.provider];
    if (!fallbackModels?.includes(fallback.model)) {
      return { structure, compatibility, startup: failure('startup', `harness.fallback.strategies[${index}].model`, 'model_not_allowlisted'), resolvedRuntime };
    }
  }
  if (harness.sandbox !== undefined && !entry.descriptor.isolationModes.includes(harness.sandbox)) {
    return { structure, compatibility, startup: failure('startup', 'harness.sandbox', 'unsupported_capability'), resolvedRuntime };
  }
  if (harness.sandbox === 'trusted_project' && resolvedRuntime === 'codex_cli') {
    return { structure, compatibility, startup: failure('startup', 'harness.sandbox', 'unsupported_capability'), resolvedRuntime };
  }
  if (harness.allowedCommands !== undefined) {
    if (harness.allowedCommands.some(command => command.startsWith('/'))) {
      return { structure, compatibility, startup: failure('startup', 'harness.allowedCommands', 'executable_forbidden'), resolvedRuntime };
    }
    if (!hasAll(input.authorization.allowedCommands, harness.allowedCommands)) {
      return { structure, compatibility, startup: failure('startup', 'harness.allowedCommands', 'command_expansion'), resolvedRuntime };
    }
  }
  if (harness.codemode === true && input.authorization.codemode !== true) {
    return { structure, compatibility, startup: failure('startup', 'harness.codemode', 'unsupported_capability'), resolvedRuntime };
  }
  if (harness.codemode === true && entry.capabilities?.permissions.codemode !== 'supported') {
    return { structure, compatibility, startup: failure('startup', 'harness.codemode', 'unsupported_capability'), resolvedRuntime };
  }
  if (harness.timeoutMs !== undefined && harness.timeoutMs > input.authorization.timeoutMs) {
    return { structure, compatibility, startup: failure('startup', 'harness.timeoutMs', 'timeout_expansion'), resolvedRuntime };
  }
  if (input.authorization.toolTimeoutMs !== undefined && harness.timeoutMs !== undefined && harness.timeoutMs < input.authorization.toolTimeoutMs) {
    return { structure, compatibility, startup: failure('startup', 'harness.timeoutMs', 'timeout_inconsistent'), resolvedRuntime };
  }
  if (!hasAll(entry.descriptor.permissionGrants, input.authorization.grants)) {
    return { structure, compatibility, startup: failure('startup', 'authorization.grants', 'permission_expansion'), resolvedRuntime };
  }
  if (!entry.descriptor.isolationModes.includes(input.authorization.isolation)) {
    return { structure, compatibility, startup: failure('startup', 'authorization.isolation', 'unsupported_capability'), resolvedRuntime };
  }
  return { structure, compatibility, startup: { ok: true, value: { runtime: resolvedRuntime, strategy } }, resolvedRuntime };
}
