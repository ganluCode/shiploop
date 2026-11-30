import { isAbsolute, normalize } from 'node:path';
import { RuntimeError } from 'shiploop-core';
import type { HarnessCommand, HarnessCommandController, RuntimeExecutionRequest, CommandProcessHandle } from 'shiploop-core';

/** Native facts must be verified by trusted adapter code for the actual executable/version.
 * A declaration is not evidence that a production CLI has been checked. */
export interface NativeSecurityCapabilities {
  readonly versionVerified: boolean;
  readonly sandbox: boolean;
  readonly commandInterception: boolean;
  readonly trustedHook: boolean;
  readonly allowedCommands: boolean;
}
export interface NativeCommandRestriction { readonly executable: string; readonly argv: readonly string[] }
export interface NativeSecurityOptions {
  readonly kind: 'codex' | 'claude';
  readonly request: RuntimeExecutionRequest;
  readonly cwd: string;
  readonly controller: HarnessCommandController;
  readonly capabilities: NativeSecurityCapabilities;
  /** Further narrowing only; never an authorization source. */
  readonly allowedCommands: readonly NativeCommandRestriction[];
}
export interface NativeSecurityConfiguration {
  readonly kind: 'codex' | 'claude';
  readonly invocationId: string;
  readonly cwd: string;
  readonly policyDigest: string;
  readonly identity: string;
  readonly sandboxRequired: boolean;
  readonly commandInterceptionRequired: true;
  readonly trustedHookRequired: true;
  readonly allowedCommands: readonly NativeCommandRestriction[];
}
function deny(reason: string): never { throw new RuntimeError('permission', reason); }
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
/** Host-only contract. Adapter must enforce interception of every command and call execute
 * immediately before the side effect. Hook code and capability evidence come exclusively
 * from trusted Host assembly; project content must not select or replace either one. */
export function createNativeSecurityProjection(options: NativeSecurityOptions) {
  const { kind, request, cwd, controller, capabilities } = options;
  if ((kind !== 'codex' && kind !== 'claude') || !capabilities || capabilities.versionVerified !== true
    || capabilities.commandInterception !== true || capabilities.trustedHook !== true
    || (kind === 'codex' && capabilities.sandbox !== true)
    || (kind === 'claude' && capabilities.allowedCommands !== true)) deny('native_security_capability_unavailable');
  if (!request?.invocationId || !request.workAccess || !/^[a-f0-9]{64}$/.test(request.workAccess.policyDigest)
    || typeof cwd !== 'string' || !isAbsolute(cwd) || normalize(cwd) !== cwd
    || !controller || typeof controller.execute !== 'function' || !Array.isArray(options.allowedCommands)
    || options.allowedCommands.length > 256) deny('native_security_configuration_invalid');
  const allowedCommands = options.allowedCommands.map(rule => {
    if (!rule || typeof rule.executable !== 'string' || !isAbsolute(rule.executable)
      || normalize(rule.executable) !== rule.executable || !Array.isArray(rule.argv) || rule.argv.length > 256
      || !rule.argv.every((arg: unknown) => typeof arg === 'string' && arg.length <= 4096 && !arg.includes('\0'))) deny('native_security_configuration_invalid');
    return { executable: rule.executable, argv: [...rule.argv] };
  });
  const configuration: NativeSecurityConfiguration = freeze({ kind, invocationId: request.invocationId, cwd,
    policyDigest: request.workAccess.policyDigest,
    identity: JSON.stringify([request.projectId, request.featureId, request.sessionId, request.identity, request.executionVersion, request.owner, request.cwd, request.permissions]),
    sandboxRequired: kind === 'codex', commandInterceptionRequired: true, trustedHookRequired: true, allowedCommands });
  const expected = JSON.stringify(configuration);
  let verified = false;
  return Object.freeze({ configuration,
    verify(actual: unknown, evidence: { readonly hookLoaded: boolean }): void {
      verified = false;
      try { if (JSON.stringify(actual) !== expected || evidence?.hookLoaded !== true) deny('native_security_configuration_drift'); }
      catch { deny('native_security_configuration_drift'); }
      verified = true;
    },
    async authorize(command: unknown) {
      if (!verified) deny('native_security_not_verified');
      const approved = await controller.authorize(command);
      if (!verified || approved.invocationId !== configuration.invocationId || approved.cwd !== configuration.cwd
        || !allowedCommands.some(rule => rule.executable === approved.executable && rule.argv.length === approved.argv.length
          && rule.argv.every((arg, index) => arg === approved.argv[index]))) deny('native_command_restricted');
      return approved;
    },
    async executeProcess(command: unknown, start: (command: Readonly<HarnessCommand>) => Promise<CommandProcessHandle>) {
      if (!verified) deny('native_security_not_verified');
      return controller.executeProcess(command, async approved => {
        if (!verified || approved.invocationId !== configuration.invocationId || approved.cwd !== configuration.cwd
          || !allowedCommands.some(rule => rule.executable === approved.executable && rule.argv.length === approved.argv.length
            && rule.argv.every((arg, index) => arg === approved.argv[index]))) deny('native_command_restricted');
        return start(approved);
      });
    },
    async execute<T>(command: unknown, run: (command: Readonly<HarnessCommand>) => Promise<T>): Promise<T> {
      if (!verified) deny('native_security_not_verified');
      return controller.execute(command, async approved => {
        if (!verified || approved.invocationId !== configuration.invocationId || approved.cwd !== configuration.cwd
          || !allowedCommands.some(rule => rule.executable === approved.executable && rule.argv.length === approved.argv.length
            && rule.argv.every((arg, index) => arg === approved.argv[index]))) deny('native_command_restricted');
        return run(approved);
      });
    },
  });
}
