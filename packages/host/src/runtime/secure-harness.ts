/** Explicit trusted registration only. No config loading, executable discovery or production route change. */
import { createStaticRuntimeRegistry, createHarnessCommandController, validateRuntimeExecutionRequest,
  validateHarnessCapabilities, assertHarnessRequirements, RuntimeError, stableStringify } from 'shiploop-core';
import type { HarnessAdapter, HarnessCapabilities, HarnessPreparedExecution, HarnessHandle, HarnessCommand,
  HarnessCommandRegistration, HarnessPrivateContext, HarnessEnvironmentOptions, RuntimeAdapterDescriptor,
  RuntimeExecutionRequest, CommandProcessHandle } from 'shiploop-core';
import { createProcessBackedHarness } from 'shiploop-core/assembly';
import type { WorkRuntimeFactory } from 'shiploop-core/assembly';
import { createClaudePreToolUse } from './claude-pretooluse.js';
import { claudeDocuments, prepareNativeDocuments } from './native-documents.js';
import { createNativeSecurityProjection } from './native-security.js';
import type { NativeSecurityCapabilities, NativeSecurityConfiguration, NativeCommandRestriction } from './native-security.js';

type ProcessOptions = Parameters<typeof createProcessBackedHarness>[0];
export interface SecureHarnessTools {
  readonly configuration: NativeSecurityConfiguration;
  readonly createClaudeHook: () => ReturnType<typeof createClaudePreToolUse>;
  /** No raw process port, owner client, environment resolver or Git service crosses this facade. */
  executeProcess(command: unknown): ReturnType<ReturnType<typeof createHarnessCommandController>['executeProcess']>;
}
export interface SecureHarnessRegistration extends Omit<ProcessOptions, 'connect' | 'capabilities' | 'environmentPolicy'> {
  readonly environmentPolicy: HarnessEnvironmentOptions;
  readonly commands: HarnessCommandRegistration & { readonly audit: NonNullable<HarnessCommandRegistration['audit']> };
  readonly native: {
    readonly kind: 'codex' | 'claude';
    readonly capabilities: NativeSecurityCapabilities;
    readonly allowedCommands: readonly NativeCommandRestriction[];
    /** Trusted executable/version adapter verifies loaded hook/config before connecting. */
    verify(configuration: NativeSecurityConfiguration): Promise<{ readonly configuration: unknown; readonly hookLoaded: boolean }>;
  };
  /** Trusted supervised tool launcher. It MUST durably register tool groups in resources.snapshot.
   * Same-group tools need no second supervisor. This callback is never project/model input. */
  readonly toolStart: (command: Readonly<HarnessCommand>, context: Readonly<HarnessPrivateContext>) => Promise<CommandProcessHandle>;
  readonly connect: (prepared: HarnessPreparedExecution, context: Readonly<HarnessPrivateContext>,
    launch: Parameters<ProcessOptions['connect']>[2], beforeTool: Parameters<ProcessOptions['connect']>[3],
    tools: SecureHarnessTools) => Promise<HarnessHandle>;
}
export interface SecureHarnessFactoryOptions {
  readonly descriptor: RuntimeAdapterDescriptor;
  readonly capabilities: HarnessCapabilities;
  readonly eventIdentityPrefix: (request: RuntimeExecutionRequest) => string;
  /** Host closure using existing workspace/grant/resource services; never deserialized config. */
  readonly forRequest: (request: RuntimeExecutionRequest, tools?: import('./native-documents.js').NativePlanningTools) => Promise<SecureHarnessRegistration>;
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
const reject = (): never => { throw new RuntimeError('configuration', 'harness_security_assembly_invalid'); };
function validate(registration: SecureHarnessRegistration) {
  const r = registration;
  if (!r || !r.workspace || !r.environmentPolicy || !r.commands?.audit || !r.native
    || !r.resources?.verifier || typeof r.resources.snapshot !== 'function'
    || typeof r.resources.verifier.verify !== 'function' || typeof r.resources.verifier.inspect !== 'function'
    || !r.process?.process || typeof r.process.process.start !== 'function' || typeof r.process.confirm !== 'function'
    || typeof r.process.inspectExecutable !== 'function' || typeof r.resolve !== 'function'
    || typeof r.deadline !== 'function' || typeof r.toolStart !== 'function' || typeof r.connect !== 'function'
    || typeof r.native.verify !== 'function') reject();
}
/** Returns a normal v2 WorkRuntimeFactory; Core owns preflight, Recorder and settlement.
 * P09-9/P09-10 can consume this opt-in entry. It does not install native production adapters.
 */
export function createSecureHarnessWorkRuntimeFactory(options: SecureHarnessFactoryOptions): WorkRuntimeFactory {
  if (!options || typeof options.forRequest !== 'function' || typeof options.eventIdentityPrefix !== 'function'
    || options.descriptor?.contractVersion !== 2) reject();
  const descriptor = freeze(structuredClone(options.descriptor));
  const capabilities = freeze(validateHarnessCapabilities(options.capabilities));
  const configure = options.forRequest, eventIdentityPrefix = options.eventIdentityPrefix;
  return context => {
    const owners = new WeakMap<HarnessPreparedExecution, HarnessAdapter>();
    const adapter: HarnessAdapter = {
      async prepare(value) {
        const request = freeze(validateRuntimeExecutionRequest(value));
        if (request.strategy.runtime !== descriptor.runtimeId
          || !descriptor.providers.some(p => p.providerId === request.strategy.provider && (p.models === undefined || p.models.includes(request.strategy.model)))
          || !descriptor.isolationModes.includes(request.permissions.isolation)
          || request.permissions.grants.some(grant => !descriptor.permissionGrants.includes(grant))) reject();
        assertHarnessRequirements(request, capabilities);
        let registration!: SecureHarnessRegistration;
        const documents = request.strategy.runtime === 'claude-cli'
          ? await prepareNativeDocuments(request, context.reader?.(request), context.bindPlanningTool) : undefined;
        try { registration = await configure(request, documents?.tools); validate(registration); } catch { documents?.close(); reject(); }
        const { connect, toolStart } = registration;
        const commands = { ...registration.commands, policy: freeze(structuredClone(registration.commands.policy)),
          audit: { ...registration.commands.audit, protectedValues: Object.freeze([...registration.commands.audit.protectedValues]) } };
        const native = { ...registration.native, capabilities: freeze(structuredClone(registration.native.capabilities)),
          allowedCommands: freeze(structuredClone(registration.native.allowedCommands)) };
        // Only this trusted closure sees environment/resource services. Protocol receives
        // bounded execution context and facade, never the WorkRuntimeFactory context.
        const bound = createProcessBackedHarness({ ...registration, capabilities, async connect(prepared, privateContext, launch, beforeTool) {
          const lifetime = new AbortController();
          const signal = commands.signal ? AbortSignal.any([commands.signal, lifetime.signal]) : lifetime.signal;
          const controller = createHarnessCommandController({ ...commands, signal, request: prepared.request, cwd: privateContext.cwd, beforeTool });
          const projection = createNativeSecurityProjection({ ...native, request: prepared.request, cwd: privateContext.cwd, controller });
          let verified: Awaited<ReturnType<typeof native.verify>>;
          try { verified = await native.verify(projection.configuration); } catch { throw new RuntimeError('permission', 'native_security_not_verified'); }
          projection.verify(verified.configuration, verified);
          await beforeTool();
          const tools: SecureHarnessTools = Object.freeze({ configuration: projection.configuration,
            createClaudeHook: () => {
              if (native.kind !== 'claude') throw new RuntimeError('configuration', 'claude_hook_runtime_mismatch');
              return createClaudePreToolUse({ ...native, request: prepared.request, cwd: privateContext.cwd,
                controller, requiredTools: ['Bash'], nativeSessionId: prepared.request.sessionId, timeoutMs: commands.timeoutMs,
                assertCurrent: async () => { await beforeTool(); return { configuration: projection.configuration, hookLoaded: true }; },
                publish: registration.commands.audit.publish, requestStop: async () => { lifetime.abort(); if (handle) await handle.stop(); } });
            },
            executeProcess: (command: unknown) => projection.executeProcess(command, async approved => {
              const toolContext = await beforeTool();
              const handle = await toolStart(approved, toolContext);
              // The launcher must already have committed its durable identity into the
              // existing resource service. Unknown tool groups cannot escape stop proof.
              const snapshot = registration.resources.snapshot(prepared);
              const registered = [snapshot.processIdentity, ...(snapshot.verificationProcesses ?? []),
                ...(snapshot.managedProcesses ?? []).map(p => p.processIdentity)];
              if (snapshot.invocationId !== prepared.request.invocationId
                || snapshot.identity.projectId !== prepared.request.projectId
                || prepared.request.identity.purpose !== 'work'
                || snapshot.identity.attemptId !== prepared.request.identity.attemptId
                || snapshot.identity.executionVersion !== prepared.request.executionVersion
                || snapshot.identity.owner !== prepared.request.owner.principalId
                || snapshot.identity.hostInstanceId !== prepared.request.owner.hostInstanceId
                || !registered.some(identity => identity && stableStringify(identity) === stableStringify(handle.identity))) {
                void handle.cancel().catch(() => {});
                throw new RuntimeError('permission', 'harness_tool_identity_unregistered');
              }
              return handle;
            }) });
          let handle: HarnessHandle;
          if (documents) claudeDocuments.set(privateContext, documents);
          if (documents && Buffer.byteLength(privateContext.prompt + documents.suffix) > 65536)
            throw new RuntimeError('configuration', 'claude_process_input_limit');
          const guardedLaunch: typeof launch = documents ? { start(input) {
            if (!input.stdin || !Buffer.from(input.stdin).equals(Buffer.from(privateContext.prompt + documents.suffix)))
              throw new RuntimeError('configuration', 'native_document_delivery_missing');
            return launch.start(input);
          } } : launch;
          try { handle = await connect(prepared, privateContext, guardedLaunch, beforeTool, tools); }
          catch { lifetime.abort(); throw new RuntimeError('process', 'harness_protocol_connect_failed'); }
          void handle.result.finally(() => { documents?.close(); lifetime.abort(); }).catch(() => undefined);
          void handle.stopped.then(() => lifetime.abort(), () => lifetime.abort());
          return { ...handle, send: () => handle.send(), cancel: () => { lifetime.abort(); return handle.cancel(); },
            stop: () => { lifetime.abort(); return handle.stop(); }, usage: () => handle.usage(),
            get result() { return handle.result; }, get stopped() { return handle.stopped; }, get events() { return handle.events; },
            get nativeSession() { return handle.nativeSession; }, get recoveryRecording() { return handle.recoveryRecording; } };
        } });
        const prepared = await bound.adapter.prepare(request);
        if (stableStringify(prepared.request) !== stableStringify(request)) reject();
        owners.set(prepared, bound.adapter); return prepared;
      },
      async start(prepared) {
        const owner = owners.get(prepared); if (!owner) return reject();
        return owner.start(prepared);
      },
    };
    const entries = [{ descriptor, adapter, capabilities }];
    createStaticRuntimeRegistry(entries, context.capabilityCatalog);
    return { entries, eventIdentityPrefix };
  };
}
