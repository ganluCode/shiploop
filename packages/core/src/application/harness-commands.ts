import { createHarnessCommandAudit } from './harness-command-audit.js';
import type { HarnessCommandAuditOptions } from './harness-command-audit.js';
import type { CommandProcessHandle } from '../ports/command-process.js';
import { basename, isAbsolute, normalize, resolve, sep } from 'node:path';
import { isPlainObject } from '../ports/validation.js';
import { RuntimeError } from '../ports/runtime-execution.js';
import type { RuntimeExecutionRequest } from '../ports/runtime-execution.js';
import type { HarnessPrivateContext, HarnessPreparationOptions } from './harness-preparation.js';
import { createWorkspaceBoundHarness } from './harness-preparation.js';
import type { HarnessWorkspaceOptions } from './harness-workspace.js';
import type { HarnessHandle, HarnessPreparedExecution } from '../ports/harness-runtime.js';

/** Exact argv only: no shell expansion, prefixes, regexes or trailing arguments. */
export interface HarnessCommandRule {
  readonly executable: string;
  readonly executableIdentity: string;
  readonly argv: readonly string[];
  readonly approval: boolean;
}
export interface HarnessCommand {
  readonly invocationId: string;
  readonly commandId: string;
  readonly tool: 'execute_command';
  readonly cwd: string;
  readonly executable: string;
  readonly argv: readonly string[];
}
export interface HarnessCommandPolicy {
  readonly policyDigest: string;
  readonly rules: readonly HarnessCommandRule[];
  /** Canonical Core data root, Git common directory and any other internal state roots. */
  readonly protectedRoots: readonly string[];
}
export interface HarnessCommandOptions {
  readonly request: RuntimeExecutionRequest;
  readonly audit?: HarnessCommandAuditOptions;
  readonly cwd: string;
  readonly policy: HarnessCommandPolicy;
  /** The F-001 preparation revalidation callback, supplied by trusted assembly. */
  readonly beforeTool: () => Promise<Readonly<HarnessPrivateContext>>;
  /** Resolve/realpath the executable and inspect a stable file identity on each check. */
  readonly inspectExecutable: (path: string) => Promise<{ readonly path: string; readonly identity: string }>;
  /** Resolve path operands including symlink aliases/ancestors; never a model callback. */
  readonly inspectPaths: (command: Readonly<HarnessCommand>) => Promise<readonly string[]>;
  readonly approve?: (command: Readonly<HarnessCommand>, signal: AbortSignal) => Promise<boolean>;
  readonly signal?: AbortSignal;
  readonly timeoutMs: number;
}
function deny(reason = 'required_permission_unavailable'): never { throw new RuntimeError('permission', reason); }
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 && !value.includes('\0');
}
function canonical(value: unknown): value is string {
  return text(value) && isAbsolute(value) && normalize(value) === value;
}
function argv(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length <= 256 && value.every(v => typeof v === 'string'
    && v.length <= 4096 && !/[\0\r\n;&|<>`$]/.test(v));
}
function commandSnapshot(value: unknown): Readonly<HarnessCommand> {
  if (!isPlainObject(value) || Object.keys(value).some(k => !['invocationId', 'commandId', 'tool', 'cwd', 'executable', 'argv'].includes(k))
    || !text(value.invocationId) || typeof value.commandId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(value.commandId)
    || value.tool !== 'execute_command'
    || !canonical(value.cwd) || !canonical(value.executable) || !argv(value.argv)) deny('command_invalid');
  return freeze({ invocationId: value.invocationId, commandId: value.commandId, tool: value.tool,
    cwd: value.cwd, executable: value.executable, argv: [...value.argv] });
}
function policySnapshot(value: HarnessCommandPolicy): HarnessCommandPolicy {
  if (!isPlainObject(value) || Object.keys(value).some(k => !['policyDigest', 'rules', 'protectedRoots'].includes(k))
    || !/^[a-f0-9]{64}$/.test(value.policyDigest) || !Array.isArray(value.rules) || value.rules.length > 256
    || !Array.isArray(value.protectedRoots) || value.protectedRoots.length > 64
    || !value.protectedRoots.every(canonical)) deny('command_policy_invalid');
  const rules = value.rules.map(r => {
    if (!isPlainObject(r) || Object.keys(r).some(k => !['executable', 'executableIdentity', 'argv', 'approval'].includes(k))
      || !canonical(r.executable) || !text(r.executableIdentity) || !argv(r.argv) || typeof r.approval !== 'boolean') deny('command_policy_invalid');
    return { executable: r.executable, executableIdentity: r.executableIdentity, argv: [...r.argv], approval: r.approval };
  });
  return freeze({ policyDigest: value.policyDigest, rules, protectedRoots: [...value.protectedRoots] });
}
/** Conservative unsupported executables. Exact trusted argv is still not an OS sandbox.
 * Git writes belong to Core's Git service and metadata lease, never this native channel.
 */
const UNSUPPORTED = new Set(['sh', 'bash', 'zsh', 'dash', 'fish', 'csh', 'ksh', 'env', 'sudo', 'su', 'doas',
  'xargs', 'eval', 'exec', 'command', 'nohup', 'timeout', 'git', 'rm', 'rmdir', 'mv']);
export function decideHarnessCommand(policy: HarnessCommandPolicy, command: HarnessCommand,
  executable: { readonly path: string; readonly identity: string }, paths: readonly string[]): HarnessCommandRule {
  const p = policySnapshot(policy); const c = commandSnapshot(command);
  if (UNSUPPORTED.has(basename(c.executable)) || UNSUPPORTED.has(basename(executable.path))) deny('command_structure_unsupported');
  if (executable.path !== c.executable || !text(executable.identity)) deny('command_executable_drift');
  if (!Array.isArray(paths) || paths.length > 512 || !paths.every(text)) deny('command_paths_invalid');
  // Inspectors resolve aliases. Also check lexical operands so a missing/incomplete alias
  // result cannot accidentally allow an explicit protected path or traversal.
  const roots = [...p.protectedRoots, resolve(c.cwd, '.git')];
  for (const path of [...paths, ...c.argv]) {
    const absolute = resolve(c.cwd, path);
    if (roots.some(root => absolute === root || absolute.startsWith(root.endsWith(sep) ? root : root + sep))) deny('command_protected_operation');
  }
  const rule = p.rules.find(r => r.executable === executable.path && r.executableIdentity === executable.identity
    && r.argv.length === c.argv.length && r.argv.every((v, i) => v === c.argv[i]));
  if (!rule) deny();
  return rule;
}

export type HarnessCommandController = ReturnType<typeof createHarnessCommandController>;
export type HarnessCommandRegistration = Omit<HarnessCommandOptions, 'request' | 'cwd' | 'beforeTool'>;

/** Production registration point for structured-command Harness adapters. Pi keeps its
 * existing explicit shell authorization. Native adapters must route EVERY tool through
 * this controller; adapters unable to enforce that requirement must not register here.
 * Trusted inspectors must resolve every path operand (including option/SQL/script paths)
 * or reject unsupported structure; an incomplete list is not a containment guarantee.
 */
export function createCommandControlledHarness(options: HarnessPreparationOptions & {
  readonly workspace: HarnessWorkspaceOptions;
  readonly commands: HarnessCommandRegistration;
  readonly start: (prepared: HarnessPreparedExecution, context: Readonly<HarnessPrivateContext>,
    commands: HarnessCommandController) => Promise<HarnessHandle>;
}) {
  const policy = policySnapshot(options.commands.policy);
  const { inspectExecutable, inspectPaths, approve, signal, timeoutMs, audit } = options.commands;
  const launch = options.start;
  return createWorkspaceBoundHarness({ ...options, async start(prepared, context, beforeTool) {
    const lifetime = new AbortController();
    const combined = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
    const controller = createHarnessCommandController({ policy, inspectExecutable, inspectPaths, approve, audit,
      signal: combined, timeoutMs: Math.min(timeoutMs, prepared.request.limits.toolTimeoutMs ?? prepared.request.limits.timeoutMs),
      request: prepared.request, cwd: context.cwd, beforeTool });
    let handle: HarnessHandle;
    try { handle = await launch(prepared, context, controller); }
    catch (error) { lifetime.abort(); throw error; }
    void handle.result.then(() => lifetime.abort(), () => lifetime.abort());
    return {
      send: () => handle.send(),
      cancel: () => { lifetime.abort(); return handle.cancel(); },
      stop: () => { lifetime.abort(); return handle.stop(); },
      usage: () => handle.usage(),
      get events() { return handle.events; }, get result() { return handle.result; },
      get stopped() { return handle.stopped; }, get nativeSession() { return handle.nativeSession; },
      get recoveryRecording() { return handle.recoveryRecording; },
    };
  } });
}

/** Invocation-local, one-use decisions. Only the trusted adapter receives this controller.
 * No approval token or native allow result is accepted from Runtime/model input.
 */
export function createHarnessCommandController(options: HarnessCommandOptions) {
  const policy = policySnapshot(options.policy);
  const invocationId = options.request.invocationId;
  const cwd = options.cwd;
  const digest = options.request.workAccess?.policyDigest;
  const { beforeTool, inspectExecutable, inspectPaths, approve, signal, timeoutMs } = options;
  if (!canonical(cwd) || policy.policyDigest !== digest || !text(invocationId)
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000
    || [beforeTool, inspectExecutable, inspectPaths].some(f => typeof f !== 'function')) deny('command_policy_invalid');
  const consumed = new Set<string>();
  const audit = options.audit ? createHarnessCommandAudit(options.request, options.audit) : undefined;
  async function execute<T>(value: unknown, run: (command: Readonly<HarnessCommand>) => Promise<T>): Promise<T> {
    const command = commandSnapshot(value);
    if (command.invocationId !== invocationId || command.cwd !== cwd) deny('command_identity_drift');
    if (consumed.has(command.commandId) || consumed.size >= 100000) deny('command_decision_consumed');
    // Burn before awaiting; failed/denied/expired requests cannot be replayed either.
    consumed.add(command.commandId);
    const local = new AbortController();
    const deadline = Date.now() + timeoutMs;
    const abort = () => local.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rejectGate: (error: RuntimeError) => void = () => {};
    const gate = new Promise<never>((_resolve, reject) => { rejectGate = reject; });
    const cancelled = () => rejectGate(new RuntimeError('permission', 'command_decision_cancelled'));
    local.signal.addEventListener('abort', cancelled, { once: true });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) local.abort();
    timer = setTimeout(() => { rejectGate(new RuntimeError('permission', 'command_decision_timed_out')); local.abort(); }, timeoutMs);
    const active = () => { if (local.signal.aborted || signal?.aborted || Date.now() >= deadline) deny('command_decision_cancelled'); };
    const bounded = async <R>(operation: () => Promise<R>): Promise<R> => {
      active();
      const operationResult = Promise.resolve().then(operation).catch(() => deny('command_decision_failed'));
      const result = await Promise.race([operationResult, gate]); active(); return result;
    };
    const check = async () => {
      const executable = freeze(structuredClone(await bounded(() => inspectExecutable(command.executable))));
      const paths = await bounded(() => inspectPaths(command));
      const decision = decideHarnessCommand(policy, command, executable, paths);
      // Final authority check follows all asynchronous command/path inspection.
      const context = await bounded(beforeTool);
      if (context.cwd !== cwd) deny('command_identity_drift');
      return decision;
    };
    try {
      const rule = await check();
      if (rule.approval) {
        if (!approve) deny('required_permission_unavailable');
        if (await bounded(() => approve(command, local.signal)) !== true) deny('command_approval_denied');
      }
      await check();
      active();
    } catch (error) {
      if (error instanceof RuntimeError && error.kind === 'permission') throw error;
      // Checker/approval errors may contain paths, secrets or raw argv.
      deny('command_decision_failed');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      local.signal.removeEventListener('abort', cancelled);
      // Observe a gate rejected by a synchronous pre-abort as well.
      void gate.catch(() => {});
    }
    // No await between final cancellation test and the trusted side-effect callback.
    active();
    return run(command);
  }
  return {
    authorize(value: unknown): Promise<Readonly<HarnessCommand>> {
      return execute(value, async command => command);
    },
    execute<T>(value: unknown, run: (command: Readonly<HarnessCommand>) => Promise<T>): Promise<T> {
      if (audit) return Promise.reject(new RuntimeError('configuration', 'command_audit_process_required'));
      return execute(value, run);
    },
    async executeProcess(value: unknown, start: (command: Readonly<HarnessCommand>) => Promise<CommandProcessHandle>) {
      if (!audit) throw new RuntimeError('configuration', 'command_audit_required');
      let admitted = false;
      try { return await execute(value, command => { admitted = true; return audit.capture(command, start); }); }
      catch (error) {
        // Only a validated identity can be correlated; invalid input never echoes raw fields.
        if (!admitted && error instanceof RuntimeError && error.reason !== 'command_decision_consumed') {
          let command: HarnessCommand | undefined;
          try { command = commandSnapshot(value); } catch { /* Not an auditable command. */ }
          if (command && command.invocationId === invocationId && command.cwd === cwd) audit.denied(command);
        }
        throw error;
      }
    },
  };
}
