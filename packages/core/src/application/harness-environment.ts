/** Trusted, reference-only environment assembly. Never reads process.env or credential files. */
import { RuntimeError } from '../ports/runtime-execution.js';
import type { RuntimeExecutionRequest } from '../ports/runtime-execution.js';
import type { WorkAccessAuthentication } from '../ports/work-access.js';
import type { WorkAuthenticationState } from '../ports/work-authentication.js';
import { isPlainObject } from '../ports/validation.js';

export interface HarnessEnvironmentBinding {
  readonly name: string;
  /** Registered Work environment UUID, never a value or filesystem path. */
  readonly reference: string;
  readonly target: 'runtime' | 'tool' | 'shared';
  readonly authentication?: boolean;
}
export interface HarnessEnvironmentAuthorization {
  readonly state: WorkAuthenticationState;
  readonly environmentRefs: readonly string[];
  readonly authentication: WorkAccessAuthentication;
}
export interface HarnessEnvironmentOptions {
  readonly bindings: readonly HarnessEnvironmentBinding[];
  /** Existing trusted grant/authentication reader, bound to the full approved request. */
  authorize(request: RuntimeExecutionRequest): Promise<HarnessEnvironmentAuthorization>;
  /** Resolve only the exact registered reference after authorization. No Host fallback. */
  resolve(request: RuntimeExecutionRequest, binding: HarnessEnvironmentBinding): Promise<string | undefined>;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function reject(reason: string): never { throw new RuntimeError('configuration', `preparation_environment_${reason}`); }
const hostOnly = /^(?:SHIPLOOP_|CORE_|DATABASE_|DB_|SQLITE_|DYLD_|LD_)/i;
const loader = /^(?:NODE_OPTIONS|NODE_PATH|BASH_ENV|ENV|SHELLOPTS|ZDOTDIR|PYTHONPATH|PYTHONHOME|RUBYOPT|PERL5OPT)$/i;
const credential = /(?:TOKEN|SECRET|PASSWORD|CREDENTIAL|API_KEY|ACCESS_KEY|AUTH)/i;
/** Separate immutable maps are the only values exposed to trusted adapter launch callbacks. */
export function createHarnessEnvironment(options: HarnessEnvironmentOptions) {
  if (!isPlainObject(options) || !Array.isArray(options.bindings) || options.bindings.length > 64
    || typeof options.authorize !== 'function' || typeof options.resolve !== 'function') reject('configuration_invalid');
  const bindings = options.bindings.map((binding: HarnessEnvironmentBinding): Readonly<HarnessEnvironmentBinding> => {
    if (!isPlainObject(binding as unknown) || Object.keys(binding).some(k => !['name','reference','target','authentication'].includes(k))
      || typeof binding.name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(binding.name)
      || typeof binding.reference !== 'string' || !uuid.test(binding.reference)
      || !['runtime','tool','shared'].includes(binding.target)
      || (binding.authentication !== undefined && typeof binding.authentication !== 'boolean')
      || hostOnly.test(binding.name) || loader.test(binding.name) || /PROXY/i.test(binding.name)
      || (binding.authentication ? binding.target !== 'runtime' : credential.test(binding.name))) reject('configuration_invalid');
    return Object.freeze({ ...binding });
  });
  if (new Set(bindings.map(b => b.name)).size !== bindings.length) reject('configuration_invalid');
  const authorize = options.authorize, resolve = options.resolve;
  async function check(request: RuntimeExecutionRequest): Promise<string> {
    try {
      const value = await authorize(request), auth = value?.authentication, approved = request.workAccess?.authentication;
      if (!isPlainObject(value) || value.state !== 'ready' || !approved || approved.status !== 'ready'
        || !isPlainObject(auth) || auth.sourceRef !== approved.sourceRef || auth.kind !== approved.kind
        || !Array.isArray(value.environmentRefs) || !Array.isArray(auth.environmentRefs)
        || [...value.environmentRefs, ...auth.environmentRefs].some(ref => typeof ref !== 'string' || !uuid.test(ref))
        || bindings.some(b => !(b.authentication ? auth.environmentRefs : value.environmentRefs).includes(b.reference)
          || (!b.authentication && auth.environmentRefs.includes(b.reference)))
        || (auth.kind === 'environment' && (auth.environmentRefs.length === 0
          || auth.environmentRefs.some(ref => !bindings.some(b => b.authentication && b.reference === ref))))) reject('authorization_failed');
      // Reference identity only; never hash a credential or retain an error from a resolver.
      return JSON.stringify({ sourceRef: auth.sourceRef, kind: auth.kind, pluginId: auth.pluginId,
        environmentRefs: [...value.environmentRefs].sort(), authenticationRefs: [...auth.environmentRefs].sort() });
    } catch { reject('authorization_failed'); }
  }
  return {
    async prepare(request: RuntimeExecutionRequest) {
      const authorization = await check(request);
      const environment: Record<string, string> = Object.create(null), toolEnvironment: Record<string, string> = Object.create(null);
      let total = 0;
      for (const binding of bindings) {
        let value: unknown;
        try { value = await resolve(request, binding); } catch { reject('resolution_failed'); }
        if (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value) > 65_536) reject('invalid');
        total += Buffer.byteLength(binding.name) + Buffer.byteLength(value);
        if (total > 262_144) reject('invalid');
        if (binding.target !== 'tool') environment[binding.name] = value;
        if (binding.target !== 'runtime') toolEnvironment[binding.name] = value;
      }
      if (await check(request) !== authorization) reject('authorization_failed');
      return Object.freeze({ environment: Object.freeze(environment), toolEnvironment: Object.freeze(toolEnvironment),
        async revalidate() { if (await check(request) !== authorization) reject('authorization_failed'); } });
    },
  };
}
