/** Local Harness transport; CommandProcessPort remains the sole signal/identity authority. */
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { WorkResourceSnapshot, WorkResourceStopVerifier } from '../../ports/work-resources.js';
import type { RuntimeStopEvidence } from '../../ports/runtime-execution.js';
import { HARNESS_CONTROL_WAIT_MS, harnessWithin } from '../../application/harness-control.js';
import { createWorkspaceBoundHarness } from '../../application/harness-preparation.js';
import type { HarnessPreparationOptions, HarnessPrivateContext } from '../../application/harness-preparation.js';
import type { HarnessWorkspaceOptions } from '../../application/harness-workspace.js';
import type { HarnessHandle, HarnessPreparedExecution } from '../../ports/harness-runtime.js';
import { RuntimeError } from '../../ports/runtime-execution.js';
import { CommandProcessError } from '../../ports/command-process.js';
import type { CommandProcessHandle, CommandProcessPort, CommandProcessOutput, ConfirmCommandProcessIdentity, CommandProcessStop } from '../../ports/command-process.js';

export interface HarnessProcessOptions {
  readonly process: CommandProcessPort;
  /** Trusted composition only, never read from the Runtime request or project config. */
  readonly argv: readonly string[];
  readonly executableIdentity: string;
  readonly inspectExecutable: (path: string) => Promise<{ readonly path: string; readonly identity: string }>;
  readonly confirm: ConfirmCommandProcessIdentity;
}
export interface HarnessProcessLaunch {
  readonly context: Readonly<HarnessPrivateContext>;
  /** Absolute session deadline supplied by the P09-7 control owner, not a fresh duration. */
  readonly deadline: number;
  readonly commandTimeoutMs: number;
  readonly maxOutputBytes: number;
  readonly stdin?: Uint8Array;
  readonly signal?: AbortSignal;
  readonly onOutput: (output: CommandProcessOutput) => Promise<void>;
}
export type HarnessProcessLauncher = ReturnType<typeof createHarnessProcessLauncher>;
export type HarnessProcess = Awaited<ReturnType<HarnessProcessLauncher['start']>>;

export function createHarnessProcessLauncher(options: HarnessProcessOptions) {
  const argv = Object.freeze([...options.argv]);
  const { process: port, inspectExecutable, executableIdentity, confirm } = options;
  if (!argv.length || !isAbsolute(argv[0]) || !executableIdentity) throw new RuntimeError('configuration', 'harness_executable_invalid');
  return { async start(input: HarnessProcessLaunch) {
    input = { ...input };
    const environment = Object.freeze({ ...input.context.environment });
    const cwd = input.context.cwd;
    const stdin = input.stdin && new Uint8Array(input.stdin);
    const check = () => {
      if (input.signal?.aborted) throw new CommandProcessError('start_aborted');
      if (Date.now() >= input.deadline) throw new RuntimeError('timeout', 'session_deadline');
    };
    check();
    if (!Number.isSafeInteger(input.deadline) || !Number.isSafeInteger(input.commandTimeoutMs) || input.commandTimeoutMs < 1) {
      throw new CommandProcessError('invalid_input');
    }
    let executable: Awaited<ReturnType<typeof inspectExecutable>>;
    try { executable = await harnessWithin(inspectExecutable(argv[0]), input.deadline - Date.now(), 'session_deadline'); }
    catch (error) {
      if (error instanceof RuntimeError && error.reason === 'session_deadline') throw error;
      throw new RuntimeError('configuration', 'harness_executable_unavailable');
    }
    if (executable.path !== argv[0] || executable.identity !== executableIdentity) throw new RuntimeError('configuration', 'harness_executable_drift');
    check();
    let handle: CommandProcessHandle;
    try { handle = await port.start({ argv, cwd, environment, stdin,
      timeoutMs: Math.min(input.commandTimeoutMs, input.deadline - Date.now()), maxInputBytes: 65_536,
      maxOutputBytes: input.maxOutputBytes }, async identity => {
      check();
      const committed = await confirm(identity);
      check();
      return committed;
    }, input.signal); }
    catch (error) {
      if (error instanceof CommandProcessError || error instanceof RuntimeError) throw error;
      throw new RuntimeError('process', 'harness_process_start_failed');
    }
    let cancellation: Promise<{ readonly accepted: boolean }> | undefined;
    let stopping: Promise<CommandProcessStop> | undefined;
    const cancel = () => cancellation ??= harnessWithin(Promise.resolve().then(() => handle.cancel()), HARNESS_CONTROL_WAIT_MS, 'cancel_wait_timeout')
      .catch(() => ({ accepted: false }));
    const stop = () => stopping ??= (async () => {
      // Observe cancellation and stopping in the same control window; do not add budgets.
      void cancel();
      return harnessWithin(handle.stopped, HARNESS_CONTROL_WAIT_MS, 'stop_wait_timeout').catch(() => ({ confirmed: false }));
    })();
    let closed = false;
    const close = () => { closed = true; void stop(); };
    // Observe result immediately; it is never gated on output callbacks or stop acceptance.
    const result = handle.result;
    void result.catch(() => { close(); });
    const stopped = harnessWithin(handle.stopped, Math.max(0, input.deadline - Date.now()) + HARNESS_CONTROL_WAIT_MS, 'stop_wait_timeout')
      .catch(() => ({ confirmed: false }));
    const iterator = handle.output[Symbol.asyncIterator]();
    const outputDone = (async (): Promise<{ readonly reason: 'consumer_closed' | 'output_overflow' | null }> => {
      let bytes = 0;
      try {
        while (!closed) {
          const remaining = Math.max(0, input.deadline - Date.now());
          const item = await harnessWithin(Promise.resolve().then(() => iterator.next()), remaining + HARNESS_CONTROL_WAIT_MS, 'output_wait_timeout');
          if (item.done) return { reason: null };
          bytes += item.value.bytes.byteLength;
          if (bytes > input.maxOutputBytes) { close(); return { reason: 'output_overflow' }; }
          await harnessWithin(Promise.resolve().then(() => input.onOutput(item.value)), Math.min(remaining, HARNESS_CONTROL_WAIT_MS), 'output_consumer_timeout');
        }
        return { reason: 'consumer_closed' };
      } catch { close(); return { reason: 'consumer_closed' }; }
      finally {
        if (iterator.return) void harnessWithin(Promise.resolve().then(() => iterator.return!()), HARNESS_CONTROL_WAIT_MS, 'output_close_timeout').catch(() => undefined);
      }
    })();
    return { identity: handle.identity, result, stopped, outputDone, cancel, stop, close };
  } };
}

/** Adapter registration for trusted native protocol modules. They own decoding/send, not
 * spawn, signals, budgets or durable identity. Tools inherit the supervisor group; separate
 * groups must use the existing trusted managed-process registry and Core stop verifier.
 * Core derives stopped from the supervised group plus that independent verifier.
 * Positive protocol stopped is not trusted as resource proof or a prerequisite.
 */
export function createProcessBackedHarness(options: HarnessPreparationOptions & {
  readonly workspace: HarnessWorkspaceOptions;
  readonly process: HarnessProcessOptions;
  /** The existing session controller owns this absolute deadline, including preparation. */
  readonly deadline: (prepared: HarnessPreparedExecution) => number;
  readonly resources: {
    readonly snapshot: (prepared: HarnessPreparedExecution) => WorkResourceSnapshot;
    readonly verifier: WorkResourceStopVerifier;
  };
  readonly connect: (prepared: HarnessPreparedExecution, context: Readonly<HarnessPrivateContext>,
    launch: HarnessProcessLauncher, beforeTool: () => Promise<Readonly<HarnessPrivateContext>>) => Promise<HarnessHandle>;
}) {
  const processOptions = { ...options.process, argv: Object.freeze([...options.process.argv]) };
  // Validate trusted executable configuration before accepting prepared executions.
  createHarnessProcessLauncher(processOptions);
  const { connect, deadline: getDeadline, resources } = options;
  return createWorkspaceBoundHarness({ ...options, start: async (prepared, context, beforeTool) => {
    const deadline = getDeadline(prepared);
    let launched: Promise<HarnessProcess> | undefined;
    let observeLaunch!: (value: HarnessProcess) => void;
    const launchReady = new Promise<HarnessProcess>(resolve => { observeLaunch = resolve; });
    const handle = await connect(prepared, context, {
      start: input => {
        if (launched) return launched;
        launched = Promise.resolve().then(async () => {
          await beforeTool();
          if (input.context !== context || input.deadline !== deadline
            || input.commandTimeoutMs > (prepared.request.limits.toolTimeoutMs ?? prepared.request.limits.timeoutMs)
            || input.maxOutputBytes > prepared.request.limits.maxOutputBytes) {
            throw new RuntimeError('configuration', 'harness_process_context_drift');
          }
          const scoped = createHarnessProcessLauncher({ ...processOptions, confirm: async identity => {
            await beforeTool();
            const committed = await processOptions.confirm(identity);
            await beforeTool();
            return committed;
          } });
          const process = await scoped.start(input);
          observeLaunch(process);
          return process;
        });
        return launched;
      },
    }, beforeTool).catch(() => {
      // A protocol failure after launch must not abandon the supervised group.
      if (launched) void launched.then(process => process.stop(), () => undefined);
      throw new RuntimeError('process', 'harness_protocol_connect_failed');
    });
    let stopping: Promise<RuntimeStopEvidence> | undefined;
    const unknown = (): RuntimeStopEvidence => ({ schemaVersion: 1, confirmed: false,
      checkedAtUtc: new Date().toISOString(), detail: 'harness_resources_stop_unknown' });
    const verify = async (): Promise<RuntimeStopEvidence> => {
      if (!launched) return unknown();
      const process = await launched;
      if (!(await process.stopped).confirmed) return unknown();
      const snapshot = structuredClone(resources.snapshot(prepared));
      const request = prepared.request, work = request.identity;
      if (work.purpose !== 'work' || snapshot.invocationId !== request.invocationId
        || snapshot.identity.projectId !== request.projectId || snapshot.identity.attemptId !== work.attemptId
        || snapshot.identity.owner !== request.owner.principalId || snapshot.identity.hostInstanceId !== request.owner.hostInstanceId
        || snapshot.identity.executionVersion !== request.executionVersion
        || !isDeepStrictEqual(snapshot.processIdentity, process.identity)) return unknown();
      const token = await resources.verifier.verify(snapshot);
      return token && isDeepStrictEqual(resources.verifier.inspect(token), snapshot)
        ? { schemaVersion: 1, confirmed: true, checkedAtUtc: new Date().toISOString(), detail: null } : unknown();
    };
    let proof: Promise<RuntimeStopEvidence> | undefined;
    const prove = () => proof ??= harnessWithin(verify(), HARNESS_CONTROL_WAIT_MS, 'stop_wait_timeout').catch(unknown);
    // The protocol may itself wait for Core resource verification. A positive
    // protocol stopped promise must never gate that same verification (cycle).
    // Observe the actual supervised process and run the independent Core verifier.
    const protocolFailure = handle.stopped.then(value => value.confirmed
      ? new Promise<RuntimeStopEvidence>(() => {}) : unknown(), unknown);
    const stopped = harnessWithin(Promise.race([launchReady.then(async process => {
      if (!(await process.stopped).confirmed) return unknown();
      return prove();
    }), protocolFailure]), Math.max(0, deadline - Date.now()) + HARNESS_CONTROL_WAIT_MS,
      'stop_wait_timeout').catch(unknown);
    const result = handle.result.then(async value => {
      if (value.terminal === 'completed') {
        const evidence = await stopped;
        if (!evidence.confirmed) throw new RuntimeError('process', 'harness_resources_stop_unknown');
        if (!launched || (await (await launched).outputDone).reason !== null) {
          throw new RuntimeError('process', 'harness_output_incomplete');
        }
      }
      return value;
    });
    void result.catch(() => undefined);
    const stop = () => stopping ??= (async () => {
      // One shared wait window, regardless of Runtime stop or transport cancel outcome.
      if (launched) void launched.then(process => process.stop(), () => undefined);
      void harnessWithin(Promise.resolve().then(() => handle.stop()), HARNESS_CONTROL_WAIT_MS, 'stop_wait_timeout').catch(() => undefined);
      return prove();
    })();
    return { ...handle, send: () => handle.send(), cancel: () => handle.cancel(), usage: () => handle.usage(),
      get events() { return handle.events; }, result,
      get nativeSession() { return handle.nativeSession; }, get recoveryRecording() { return handle.recoveryRecording; }, stop, stopped };
  } });
}
