/** Codex single-attempt transport. Core owns durable receipts, fencing and settlement. */
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { CommandProcessError, RuntimeError, stableStringify, validateRuntimeExecutionRequest } from 'shiploop-core';
import type { HarnessAdapter, HarnessHandle, HarnessPreparedExecution, HarnessSendReceipt,
  CommandProcessPort, CommandProcessIdentity, RuntimeExecutionRequest, RuntimeUsageReport, RuntimeStopEvidence, RuntimeEvent } from 'shiploop-core';
import { createHarnessProcessLauncher } from 'shiploop-core/assembly';
import type { HarnessProcess } from 'shiploop-core/assembly';
import { createCodexPreparation } from './codex-preparation.js';
import { prepareNativeDocuments, type NativeDocuments } from './native-documents.js';
import type { CodexPreparationOptions } from './codex-preparation.js';
import { CodexJsonlDecoder, createCodexEventProjector } from './codex-runner-protocol.js';
import type { CodexDecodedValue, CodexStderrDiagnostic } from './codex-runner-protocol.js';
import { PiRunnerEventChannel, normalizePiRunnerEvent } from './pi-runner-protocol.js';

export interface CodexAdapterOptions {
  readonly documents?: NativeDocuments;
  readonly documentReader?: import('shiploop-core/assembly').WorkRuntimeContext['reader'];
  readonly bindPlanningTool?: import('shiploop-core/assembly').WorkRuntimeContext['bindPlanningTool'];
  /** Trusted Attempt-scoped security assembly; never deserialized from project/model input. */
  readonly preparation: (request: RuntimeExecutionRequest) => CodexPreparationOptions;
  readonly process: CommandProcessPort;
  readonly confirm: (identity: CommandProcessIdentity, request: RuntimeExecutionRequest) => Promise<{ readonly launchId: string }>;
  readonly inspectExecutable: (path: string) => Promise<{ readonly path: string; readonly identity: string }>;
  readonly maxExecutions: number;
  /** Monotonic elapsed-time observation only. */
  readonly now?: () => number;
}
const isStderr = (value: CodexDecodedValue): value is CodexStderrDiagnostic => value.stream === 'stderr' && value.diagnostic === 'stderr_line';
const hash = (value: unknown) => createHash('sha256').update(stableStringify(value)).digest('hex');
const failure = (reason: string) => new RuntimeError('protocol', reason);
const unknownStop = (): RuntimeStopEvidence => ({ schemaVersion: 1, confirmed: false,
  checkedAtUtc: new Date().toISOString(), detail: 'codex_resources_stop_unknown' });
type Prepared = { preparation: ReturnType<typeof createCodexPreparation>; digest: string; input: string;
  executableIdentity: string; deadline: number; documents?: NativeDocuments; cwd: string };

/** No eviction: even failed/unknown launches retain their admission until Core retires
 * this trusted scope. This table provides no cross-Host-restart or commandId guarantee.
 */
export function createCodexAdapter(options: CodexAdapterOptions): HarnessAdapter {
  const { preparation: configure, process: port, confirm, inspectExecutable, maxExecutions } = options;
  const now = options.now ?? (() => performance.now());
  if (!Number.isSafeInteger(maxExecutions) || maxExecutions < 1 || maxExecutions > 4096) {
    throw new RuntimeError('configuration', 'codex_scope_bound_invalid');
  }
  const owned = new WeakMap<HarnessPreparedExecution, Prepared>();
  const invocations = new Map<string, { input: string; digest: string; handle: HarnessHandle }>();
  const versions = new Map<string, number>();
  const versionKey = (r: RuntimeExecutionRequest) => stableStringify([r.projectId, r.identity]);
  const current = (r: RuntimeExecutionRequest) => {
    if (r.executionVersion < (versions.get(versionKey(r)) ?? r.executionVersion)) throw failure('codex_stale_execution');
  };
  return {
    async prepare(value) {
      const request = validateRuntimeExecutionRequest(value);
      const deadline = Date.now() + request.limits.timeoutMs;
      const configuration = configure(request);
      const executableIdentity = configuration.executableIdentity;
      const documents = options.documents ?? await prepareNativeDocuments(request, options.documentReader?.(request), options.bindPlanningTool);
      const preparation = createCodexPreparation(configuration, documents?.suffix);
      const prepared = await preparation.prepare(request);
      const command = await preparation.command(prepared, prepared.request);
      owned.set(prepared, { preparation, digest: hash([prepared, command, executableIdentity]), input: hash(prepared.request),
        executableIdentity, deadline, documents, cwd: command.cwd });
      return prepared;
    },
    async start(prepared) {
      const state = owned.get(prepared);
      if (!state) throw new RuntimeError('configuration', 'preparation_handle_invalid');
      const r = prepared.request;
      if (r.identity.purpose !== 'work') throw failure('codex_work_required');
      current(r);
      const existing = invocations.get(r.invocationId);
      if (existing) {
        if (existing.input !== state.input || existing.digest !== state.digest) throw failure('codex_invocation_conflict');
        return existing.handle;
      }
      if (r.executionVersion <= (versions.get(versionKey(r)) ?? -1)) throw failure('codex_stale_execution');
      if (invocations.size >= maxExecutions) throw new RuntimeError('process', 'codex_invocation_capacity');
      // Everything above is synchronous: reserve identity before security checks or process startup.
      versions.set(versionKey(r), r.executionVersion);
      const handle = connect(prepared, state, () => current(r), { port, confirm, inspectExecutable, now });
      invocations.set(r.invocationId, { input: state.input, digest: state.digest, handle });
      return handle;
    },
  };
}

function connect(prepared: HarnessPreparedExecution, state: Prepared, current: () => void,
  options: { port: CommandProcessPort; confirm: CodexAdapterOptions['confirm']; inspectExecutable: CodexAdapterOptions['inspectExecutable']; now: () => number }): HarnessHandle {
  const r = prepared.request;
  const recovery = state.preparation.recovery(prepared);
  const resumed = recovery.nativeId !== null;
  const inherited = new Set(recovery.inheritedEventIds);
  const seen = new Map<string, string>();
  let finalText = '';
  const projector = createCodexEventProjector({ request: r, eventIdentityPrefix: `codex.${r.invocationId}` });
  const decoder = new CodexJsonlDecoder({ maxLineBytes: Math.min(16_384, r.limits.maxOutputBytes),
    maxOutputBytes: r.limits.maxOutputBytes, maxEvents: r.limits.maxEvents, queueSize: r.limits.maxEvents });
  let issue: string | null = null, lastEventSequence: number | null = null;
  let nativeId: string | null = null, usage: RuntimeUsageReport | null = null;
  let terminal = false, startedAt: number | null = null;
  let delivery: Promise<HarnessSendReceipt> | undefined;
  let launched: HarnessProcess | undefined;
  const channel = new PiRunnerEventChannel(() => fail('codex_consumer_closed'));
  function fail(reason: string) {
    issue ??= reason;
    if (launched) void launched.cancel();
  }
  let resolveLaunch!: (process: HarnessProcess) => void, rejectLaunch!: (error: unknown) => void;
  const launchReady = new Promise<HarnessProcess>((resolve, reject) => { resolveLaunch = resolve; rejectLaunch = reject; });
  const onOutput = async (output: { stream: 'stdout' | 'stderr'; bytes: Uint8Array }) => {
    if (issue || terminal) return;
    try {
      current();
      if (output.stream === 'stderr') decoder.pushStderr(output.bytes); else decoder.pushStdout(output.bytes);
      let value;
      while ((value = decoder.read()) !== null) {
        if (isStderr(value)) {
          if (output.stream !== 'stderr') throw failure('codex_unknown_frame');
          continue;
        }
        if (value.type === 'thread.started') {
          const id = value.thread_id ?? value.threadId;
          if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) throw failure('codex_native_session_invalid');
          if (resumed && id !== recovery.nativeId) throw failure('codex_native_session_conflict');
          if (nativeId !== null && nativeId !== id) throw failure('codex_native_session_conflict');
          if (nativeId === id) continue;
          nativeId = id;
        }
        if (resumed && value.type !== 'thread.started') {
          if (nativeId === null) throw failure('codex_recovery_native_identity_missing');
          const id = value.event_id;
          if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) throw failure('codex_recovery_event_identity_missing');
          if (inherited.has(id)) continue;
          const digest = hash(value), previous = seen.get(id);
          if (previous !== undefined) {
            if (previous !== digest) throw failure('codex_recovery_event_identity_conflict');
            continue;
          }
          seen.set(id, digest);
          if (projector.projectedTerminal()) throw failure('codex_event_after_terminal');
          if (value.type === 'turn.completed' && recovery.usageScope !== 'current_turn') {
            // A total without a verified scope/baseline is never a delta.
            value = { ...value, usage: undefined };
          }
        }
        if (projector.projectedTerminal() && value.type !== 'turn.completed' && value.type !== 'turn.failed' && value.type !== 'error') {
          throw failure('codex_event_after_terminal');
        }
        for (const projected of projector.project([value])) {
          if (state.documents && value.type === 'item.completed') {
            const item = value.item as { text?: unknown } | undefined;
            finalText = projected.event.kind === 'message' && typeof item?.text === 'string' ? item.text : '';
          }
          const projectedEvent = projected.event;
          const event = normalizePiRunnerEvent(resumed && recovery.usageScope === 'unknown' && projectedEvent.payload.kind === 'usage'
            ? { ...projectedEvent, payload: { ...projectedEvent.payload, usage: { ...projectedEvent.payload.usage, coverage: 'unknown' } } }
            : projectedEvent);
          const { kind: payloadKind, ...payload } = event.payload;
          const wire = { ...event, payload: (payloadKind === 'usage' && event.payload.kind === 'usage' ? event.payload.usage : payload) as RuntimeEvent['payload'] };
          if (!channel.push(wire)) throw failure('codex_event_backpressure');
          lastEventSequence = event.sequence;
          if (event.payload.kind === 'usage') usage = event.payload.usage;
        }
      }
    } catch (error) { fail(error instanceof RuntimeError ? error.reason : 'codex_output_failed'); }
  };
  const result = launchReady.then(async process => {
    // Observe exit and drain independently. The launcher's bounded output consumer runs
    // even when the Recorder is not polling, and its result rejection is already observed.
    const [outcome, drained] = await Promise.all([process.result, process.outputDone]);
    try { current(); } catch { fail('codex_stale_execution'); }
    if (!issue) {
      try { decoder.finishStdout(); decoder.finishStderr(); }
      catch (error) { fail(error instanceof RuntimeError ? error.reason : 'codex_output_incomplete'); }
    }
    if (!issue && (drained.reason || outcome.droppedOutputBytes > 0)) fail('codex_output_incomplete');
    if (!issue && outcome.reason) fail(`codex_${outcome.reason}`);
    if (!issue && (outcome.signal !== null || outcome.exitCode !== 0)) fail('codex_process_exit');
    if (!issue && projector.terminalState() !== 'completed') fail(projector.terminalState() === null ? 'codex_missing_terminal' : 'codex_native_failure');
    if (!issue && projector.gaps().length) fail('codex_recording_gap');
    if (!issue && state.documents) {
      for (const payload of await state.documents.evidence(state.cwd, finalText)) {
        const sequence = (lastEventSequence ?? 0) + 1;
        if (sequence > r.limits.maxEvents || !channel.push({ schemaVersion: 1, kind: 'diagnostic',
          sequence, eventId: `codex.${r.invocationId}.${sequence}`, occurredAtUtc: new Date().toISOString(),
          payload: payload as RuntimeEvent['payload'] })) { fail('codex_event_backpressure'); break; }
        lastEventSequence = sequence;
      }
      finalText = '';
    }
    terminal = true; channel.close();
    return Object.freeze({ schemaVersion: 1 as const,
      terminal: outcome.reason === 'timed_out' ? 'timed_out' as const : outcome.reason === 'cancelled' ? 'cancelled' as const : issue ? 'failed' as const : 'completed' as const,
      reason: issue, exitCode: outcome.exitCode, signal: outcome.signal, durationMs: startedAt === null ? null : Math.max(0, Math.floor(options.now() - startedAt)),
      usage: usage && Object.freeze(usage), lastEventSequence, providerSessionId: nativeId });
  }).catch(error => {
    terminal = true; channel.close();
    throw error instanceof RuntimeError ? error : new RuntimeError('process', 'codex_process_lost');
  });
  void result.finally(() => state.documents?.close()).catch(() => undefined);
  // Group exit alone is not proof that all registered native/tool resources have stopped.
  // F-006 adds the existing independent Core resource verifier, never protocol inference.
  const stopped = launchReady.then(async process => { await process.stopped; return unknownStop(); }, unknownStop);
  return {
    send: (...args: unknown[]) => {
      if (args.length) return Promise.reject(failure('codex_initial_input_only'));
      try { current(); } catch (error) { return Promise.reject(error); }
      if (delivery) return delivery;
      if (terminal) return Promise.reject(failure('codex_execution_terminal'));
      delivery = Promise.resolve().then(async () => {
        current();
        const command = await state.preparation.command(prepared, r);
        if (hash([prepared, command, state.executableIdentity]) !== state.digest) throw failure('codex_prepared_input_drift');
        current();
        const launch = createHarnessProcessLauncher({ process: options.port, argv: command.argv,
          executableIdentity: state.executableIdentity, inspectExecutable: options.inspectExecutable,
          confirm: async identity => {
            current(); await state.preparation.command(prepared, r);
            const receipt = await options.confirm(identity, r);
            current(); await state.preparation.command(prepared, r);
            if (receipt.launchId !== identity.launchId) throw new CommandProcessError('confirmation_failed');
            return receipt;
          } });
        startedAt = options.now();
        launched = await launch.start({ context: { cwd: command.cwd, environment: command.environment,
          toolEnvironment: {}, prompt: '', inputManifest: '' }, deadline: state.deadline,
          commandTimeoutMs: command.timeoutMs, maxOutputBytes: command.maxOutputBytes, stdin: command.stdin, onOutput });
        if (issue) void launched.cancel();
        resolveLaunch(launched);
        return Object.freeze({ accepted: true, reason: null });
      }).catch(error => {
        const safe = error instanceof RuntimeError ? error : new RuntimeError('process',
          error instanceof CommandProcessError ? `codex_start_${error.reason}` : 'codex_start_unknown');
        rejectLaunch(safe); throw safe;
      });
      void delivery.catch(() => undefined);
      return delivery;
    },
    result, stopped, events: channel, recoveryRecording: Promise.resolve(recovery.recording),
    usage: async () => usage,
    cancel: async () => launched ? { ...await launched.cancel(), reason: null } : { accepted: false, reason: 'codex_not_started' },
    stop: async () => { if (launched) await launched.stop(); return unknownStop(); },
    get nativeSession() { return { runtimeId: 'codex', providerSessionId: nativeId, sessionFile: null }; },
  };
}
