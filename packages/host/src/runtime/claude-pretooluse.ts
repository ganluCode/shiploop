import { createHmac, randomBytes } from 'node:crypto';
import { RuntimeError } from 'shiploop-core';
import type { RuntimeEventPayload } from 'shiploop-core';
import { createNativeSecurityProjection } from './native-security.js';
import type { NativeSecurityOptions } from './native-security.js';

export interface ClaudeHookAssembly extends Omit<NativeSecurityOptions, 'kind'> {
  readonly requiredTools: readonly string[];
  readonly nativeSessionId: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs: number;
  /** Trusted transport verifies invocation/Attempt/generation and loaded settings on every request. */
  readonly assertCurrent: () => Promise<{ readonly configuration: unknown; readonly hookLoaded: boolean }>;
  readonly publish: (event: RuntimeEventPayload) => boolean | void;
  /** Delegates to existing supervised stopping; never releases Core resources. */
  readonly requestStop: (failure: RuntimeError) => void | Promise<void>;
}
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const token = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(v);
function fail(reason: string): never { throw new RuntimeError('permission', reason); }

/** Host-only private endpoint. Keep the returned object inside the trusted transport closure;
 * no channel token/configuration is accepted from CLI JSON, project content or model arguments.
 * This supports only exact, unquoted argv serialization. Shell syntax is never interpreted.
 */
export function createClaudePreToolUse(options: ClaudeHookAssembly) {
  if (!options || !token(options.nativeSessionId) || !Array.isArray(options.requiredTools) || options.requiredTools.some(t => t !== 'Bash')
    || !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 600000
    || typeof options.assertCurrent !== 'function' || typeof options.publish !== 'function'
    || typeof options.requestStop !== 'function') fail('claude_hook_configuration_invalid');
  const projection = createNativeSecurityProjection({ ...options, kind: 'claude' });
  const commands = new Map<string, { executable: string; argv: readonly string[] }>();
  for (const rule of projection.configuration.allowedCommands) {
    const words = [rule.executable, ...rule.argv];
    // Anything needing quoting, substitution, shell operators or expansion remains unsupported.
    if (words.some(w => !/^[A-Za-z0-9_./:=,@%+-]+$/.test(w))) continue;
    const rendered = words.join(' ');
    if (commands.has(rendered)) fail('claude_hook_configuration_invalid');
    commands.set(rendered, rule);
  }
  const key = randomBytes(32);
  const id = (value: string) => `claude-${createHmac('sha256', key).update(value).digest('hex').slice(0, 24)}`;
  const consumed = new Set<string>();
  let stopped: RuntimeError | undefined;
  const stop = (reason: string) => {
    if (stopped) return;
    stopped = new RuntimeError('permission', reason);
    try { void Promise.resolve(options.requestStop(stopped)).catch(() => {}); } catch { /* Stop remains unconfirmed. */ }
  };
  const response = (allowed: boolean, reason: string) => Buffer.from(JSON.stringify({ hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: allowed ? 'allow' : 'deny', permissionDecisionReason: reason,
  } }) + '\n');
  const emit = (callId: string, allowed: boolean, reason: string) => {
    const result: unknown = options.publish({ kind: 'diagnostic', code: 'claude.permission', message: JSON.stringify({
      call: callId, decision: allowed ? 'allow' : 'deny', reason, policy: projection.configuration.policyDigest,
    }) });
    if (result === false || (object(result) && typeof result.then === 'function')) fail('claude_hook_audit_failed');
  };
  return Object.freeze({
    configuration: projection.configuration,
    /** Called exclusively by authenticated invocation-owned transport, never a public Host route. */
    async receive(bytes: Uint8Array): Promise<Uint8Array> {
      let callId = id('invalid');
      let timer: ReturnType<typeof setTimeout> | undefined;
      const local = new AbortController();
      let rejectGate: (e: RuntimeError) => void = () => {};
      const gate = new Promise<never>((_resolve, reject) => { rejectGate = reject; });
      const cancel = () => { local.abort(); rejectGate(new RuntimeError('permission', 'claude_hook_cancelled')); };
      const active = () => {
        if (stopped) fail(stopped.reason);
        if (local.signal.aborted || options.signal?.aborted) fail('claude_hook_cancelled');
      };
      const bounded = async <T>(operation: () => Promise<T>) => {
        active(); const value = await Promise.race([Promise.resolve().then(operation), gate]); active(); return value;
      };
      options.signal?.addEventListener('abort', cancel, { once: true });
      if (options.signal?.aborted) cancel();
      timer = setTimeout(() => { rejectGate(new RuntimeError('permission', 'claude_hook_timed_out')); local.abort(); }, options.timeoutMs);
      try {
        active();
        if (!(bytes instanceof Uint8Array) || bytes.byteLength > 65536) fail('claude_hook_parse_failed');
        let raw: unknown;
        try { raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
        catch { fail('claude_hook_parse_failed'); }
        if (!object(raw) || raw.hook_event_name !== 'PreToolUse' || !token(raw.tool_use_id)
          || !token(raw.session_id) || raw.session_id !== options.nativeSessionId || raw.cwd !== projection.configuration.cwd || !object(raw.tool_input)
          || typeof raw.transcript_path !== 'string'
          || Object.keys(raw).some(k => !['hook_event_name', 'tool_name', 'tool_input', 'tool_use_id', 'session_id', 'cwd', 'transcript_path', 'permission_mode'].includes(k))) fail('claude_hook_parse_failed');
        const hook = raw as Record<string, unknown>;
        // Session and transcript are untrusted metadata, never authorization or file lookup sources.
        callId = id(hook.tool_use_id as string);
        if (consumed.has(hook.tool_use_id as string) || consumed.size >= 100000) fail('claude_hook_replayed');
        consumed.add(hook.tool_use_id as string);
        if (hook.tool_name !== 'Bash' || !options.requiredTools.includes('Bash')) fail('claude_hook_tool_unsupported');
        const input = hook.tool_input as Record<string, unknown>;
        if (typeof input.command !== 'string' || Object.keys(input).some(k => !['command', 'description', 'timeout'].includes(k))
          || (input.description !== undefined && (typeof input.description !== 'string' || input.description.length > 4096))
          || (input.timeout !== undefined && (!Number.isSafeInteger(input.timeout) || Number(input.timeout) < 1))) fail('claude_hook_arguments_invalid');
        const rule = commands.get(input.command);
        if (rule === undefined) fail('claude_hook_command_restricted');
        const verify = async () => {
          const evidence = await bounded(options.assertCurrent);
          projection.verify(evidence.configuration, evidence);
        };
        await verify();
        await bounded(() => projection.authorize({ invocationId: projection.configuration.invocationId,
          commandId: hook.tool_use_id as string, tool: 'execute_command', cwd: projection.configuration.cwd,
          executable: rule.executable, argv: rule.argv }));
        await verify(); active();
        emit(callId, true, 'core_allowed');
        return response(true, 'core_allowed');
      } catch {
        // Only controlled reason codes are exposed; callback exceptions can contain secrets.
        const reason = local.signal.aborted ? (options.signal?.aborted ? 'claude_hook_cancelled' : 'claude_hook_timed_out') : 'claude_hook_denied';
        stop(reason);
        try { emit(callId, false, reason); } catch { stop('claude_hook_audit_failed'); }
        return response(false, reason);
      } finally {
        clearTimeout(timer); options.signal?.removeEventListener('abort', cancel); local.abort(); void gate.catch(() => {});
      }
    },
    disconnect() { stop('claude_hook_channel_lost'); },
  });
}
