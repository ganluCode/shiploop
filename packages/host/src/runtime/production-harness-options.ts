/** Explicit production installation, assembled as code; no executable/plugin discovery. */
import { createStaticRuntimeCapabilityCatalog, RuntimeError } from 'shiploop-core';
import type { RuntimeCapabilityDescriptor } from 'shiploop-core';
import type { CommandProcessBackend } from 'shiploop-core/assembly';
import type { HostStartOptions } from './host-startup.js';
import { productionPiOptions } from './production-pi.js';
import { createCodexWorkRuntimeFactory } from './codex-work-runtime.js';
import type { CodexWorkRuntimeFactoryOptions } from './codex-work-runtime.js';
import { createClaudeHarnessWorkRuntimeFactory } from './claude-cli-contract.js';
import { createProductionHarnessFactory, productionHarnessLaunchSettings } from './production-harness.js';
import type { ProductionHarnessRoute, ProductionHarnessLaunchSettings } from './production-harness.js';
import type { HarnessCredentialDiagnostics } from './harness-credentials.js';
import type { NativePlanningTools } from './native-documents.js';

export interface ProductionHarnessInstallation {
  readonly credentials: HarnessCredentialDiagnostics;
  readonly codex?: Omit<CodexWorkRuntimeFactoryOptions, 'forRequest'> & {
    readonly forRequest: (request: Parameters<CodexWorkRuntimeFactoryOptions['forRequest']>[0], launch: ProductionHarnessLaunchSettings | undefined, tools?: NativePlanningTools) => ReturnType<CodexWorkRuntimeFactoryOptions['forRequest']>;
  };
  readonly claude?: Omit<Parameters<typeof createClaudeHarnessWorkRuntimeFactory>[0], 'forRequest'> & {
    readonly forRequest: (request: Parameters<CodexWorkRuntimeFactoryOptions['forRequest']>[0], launch: ProductionHarnessLaunchSettings | undefined, tools?: NativePlanningTools) => ReturnType<Parameters<typeof createClaudeHarnessWorkRuntimeFactory>[0]['forRequest']>;
  };
  readonly authorization?: ProductionHarnessRoute['authorization'];
  /** Existing readiness service for each installed native route; no inference/login. */
  readonly nativeReadiness: NonNullable<Awaited<ReturnType<typeof productionPiOptions>>['executionReadiness']>;
}

/** The default keeps existing Pi behavior. Missing native installations stay absent,
 * so a project cannot promote itself to a usable CLI by editing configuration.
 * Installed factories retain all P09-8/9/10 native verification and stop semantics. */
export async function productionHarnessOptions(dataRoot: string, installation?: ProductionHarnessInstallation,
  commandProcessBackend?: CommandProcessBackend): Promise<Pick<HostStartOptions,
    'capabilityCatalog' | 'workRuntimeFactory' | 'gitAgentRuntimeFactory' | 'notificationChannels' | 'executionReadiness'>> {
  const pi = await productionPiOptions(dataRoot, commandProcessBackend);
  if (!installation) {
    return { ...pi, executionReadiness: async (input: Parameters<NonNullable<typeof pi.executionReadiness>>[0]) => {
      const legacy = input.strategies.filter(item => item.strategy.runtime === 'pi');
      const issues = [...((legacy.length || input.strategies.length === 0) && pi.executionReadiness
        ? await pi.executionReadiness({ ...input, strategies: legacy }) : [])];
      for (const item of input.strategies.filter(item => item.strategy.runtime !== 'pi')) {
        issues.push({ stage: 'runtime', reason: 'production_harness_runtime_uninstalled', taskId: item.taskId });
      }
      return issues;
    } };
  }
  const routes: ProductionHarnessRoute[] = [];
  const descriptors: RuntimeCapabilityDescriptor[] = [];
  const piDescriptor = pi.capabilityCatalog?.resolve('pi');
  if (pi.workRuntimeFactory && piDescriptor) {
    routes.push({ runtimeId: 'pi', factory: pi.workRuntimeFactory, authorization: installation.authorization });
    descriptors.push(piDescriptor);
  }
  if (installation.codex) {
    const codex = installation.codex;
    routes.push({ runtimeId: 'codex', factory: context => createCodexWorkRuntimeFactory({ ...codex,
      forRequest: (request, tools) => codex.forRequest(request, productionHarnessLaunchSettings(context, request), tools) })(context), authorization: installation.authorization });
    descriptors.push(codex.descriptor);
  }
  if (installation.claude) {
    const claude = installation.claude;
    routes.push({ runtimeId: 'claude-cli', factory: context => createClaudeHarnessWorkRuntimeFactory({ ...claude,
      forRequest: (request, tools) => claude.forRequest(request, productionHarnessLaunchSettings(context, request), tools) })(context), authorization: installation.authorization });
    descriptors.push(claude.descriptor);
  }
  if (!routes.length) throw new RuntimeError('configuration', 'production_harness_routes_missing');
  const capabilityCatalog = createStaticRuntimeCapabilityCatalog(descriptors);
  const nativeReadiness = installation.nativeReadiness;
  if (typeof nativeReadiness !== 'function') throw new RuntimeError('configuration', 'production_harness_readiness_missing');
  return { ...pi, capabilityCatalog,
    workRuntimeFactory: createProductionHarnessFactory({ routes, credentials: installation.credentials }),
    executionReadiness: async (input: Parameters<typeof nativeReadiness>[0]) => {
      const native = input.strategies.filter(item => item.strategy.runtime !== 'pi');
      const legacy = input.strategies.filter(item => item.strategy.runtime === 'pi');
      const issues = [...(legacy.length && pi.executionReadiness ? await pi.executionReadiness({ ...input, strategies: legacy }) : [])];
      if (native.length) issues.push(...await nativeReadiness({ ...input, strategies: native }));
      return issues;
    },
  };
}
