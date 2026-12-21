import { RuntimeError } from 'shiploop-core';
import type { HarnessHandle, RuntimeExecutionRequest, RuntimeExecutionResult, RuntimeEvent, RuntimeStopEvidence, RuntimeUsageReport, RuntimeCancelReceipt } from 'shiploop-core';
import type { SecureHarnessRegistration } from './secure-harness.js';
type ConnectionArguments = Parameters<SecureHarnessRegistration['connect']>;
type HarnessPrivateContext = ConnectionArguments[1];
type HarnessProcessLauncher = ConnectionArguments[2];
import { ClaudeStreamDecoder, ClaudeStreamMapper } from './claude-stream-protocol.js';
import { normalizeClaudeResult } from './claude-result-normalization.js';
import { claudeDocuments } from './native-documents.js';

export interface ClaudeHarnessConnectionOptions {
  readonly request: RuntimeExecutionRequest; readonly context: HarnessPrivateContext; readonly deadline: number;
  readonly launch: HarnessProcessLauncher; readonly eventIdentityPrefix: string; readonly signal?: AbortSignal;
  readonly publishResult?: (text: string) => Promise<{ readonly reference: string }> | { readonly reference: string };
}
interface ClaudeProcess {
  readonly result: Promise<{ readonly exitCode: number | null; readonly signal: string | null; readonly reason: string | null }>;
  readonly outputDone: Promise<{ readonly reason: string | null }>;
  readonly stopped: Promise<{ readonly confirmed: boolean }>;
  readonly cancel: () => Promise<{ readonly accepted: boolean }>;
  readonly stop: () => Promise<{ readonly confirmed: boolean }>;
}
function failure(reason: string, kind: ConstructorParameters<typeof RuntimeError>[0] = 'process'): RuntimeError { return new RuntimeError(kind, reason); }

/** Claude native connector: start prepares a handle; first send owns the only launch and input delivery. */
export async function createClaudeHarnessConnection(options: ClaudeHarnessConnectionOptions): Promise<HarnessHandle> {
  const { request } = options;
  const documents = claudeDocuments.get(options.context);
  let finalText = '';
  // Native continuation has no verified resume-specific isolation or managed source
  // handoff yet. Never silently start a new process for a selected source.
  if (request.recovery.mode !== 'new' && request.recovery.source !== undefined) {
    throw failure('claude_recovery_unavailable', 'configuration');
  }
  const decoder = new ClaudeStreamDecoder();
  const mapper = new ClaudeStreamMapper({ request, eventIdentityPrefix: options.eventIdentityPrefix, maxEvents: request.limits.maxEvents, maxOutputBytes: request.limits.maxOutputBytes });
  const queue: RuntimeEvent[] = [], waiters: Array<(value: IteratorResult<RuntimeEvent>) => void> = [];
  let closed = false, launched: Promise<ClaudeProcess> | undefined, cancelled = false, terminal = false;
  let protocolFailure: RuntimeError | null = null;
  let delivery: Promise<{ accepted: true; reason: null }> | undefined;
  let resolveResult!: (value: RuntimeExecutionResult) => void, rejectResult!: (reason: unknown) => void;
  const result = new Promise<RuntimeExecutionResult>((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
  void result.catch(() => undefined);
  let resolveStopped!: (value: RuntimeStopEvidence) => void;
  const stopped = new Promise<RuntimeStopEvidence>(resolve => { resolveStopped = resolve; });
  let stopPromise: Promise<{ readonly confirmed: boolean }> | undefined;
  const close = () => { if (closed) return; closed = true; while (waiters.length) waiters.shift()!({ done: true, value: undefined }); };
  const emit = (event: RuntimeEvent) => { const waiter = waiters.shift(); waiter ? waiter({ done: false, value: event }) : queue.push(event); };
  const stopProcess = async (started: ClaudeProcess): Promise<{ readonly confirmed: boolean }> => stopPromise ??= Promise.resolve().then(() => started.stop()).catch(() => ({ confirmed: false }));
  const events: AsyncIterable<RuntimeEvent> = { [Symbol.asyncIterator]() { return {
    next: async () => { const event = queue.shift(); if (event) return { done: false, value: event }; if (closed) return { done: true, value: undefined }; return new Promise<IteratorResult<RuntimeEvent>>(resolve => waiters.push(resolve)); },
    return: async () => { close(); return { done: true, value: undefined }; },
  }; } };
  const launchOnce = (): Promise<ClaudeProcess> => launched ??= Promise.resolve().then(async () => {
    if (cancelled) throw failure('claude_cancelled');
    const started = await options.launch.start({ context: options.context, deadline: options.deadline, commandTimeoutMs: request.limits.timeoutMs,
      maxOutputBytes: request.limits.maxOutputBytes, stdin: Buffer.from(options.context.prompt + (documents?.suffix ?? '')), signal: options.signal,
      onOutput: async output => {
        if (output.stream === 'stderr') return;
        try {
          for (const record of decoder.push(output.bytes)) {
            const mapped = mapper.accept(record); for (const event of mapped.events) emit(event);
            if (documents && mapped.result) finalText = (record as { result: string }).result;
          }
        } catch (cause) {
          if (protocolFailure === null) protocolFailure = cause instanceof RuntimeError ? cause : failure('claude_protocol_failed', 'protocol');
          throw protocolFailure;
        }
      },
    });
    return started as ClaudeProcess;
  });
  const settle = async (started: ClaudeProcess) => {
    const [facts, outputFacts, stopFacts] = await Promise.all([started.result, started.outputDone, started.stopped]);
    try { decoder.finish(); }
    catch (cause) { protocolFailure ??= cause instanceof RuntimeError ? cause : failure('claude_protocol_failed', 'protocol'); }
    if (protocolFailure !== null || mapper.failure !== null || outputFacts.reason !== null) await stopProcess(started);
    resolveStopped({ schemaVersion: 1, confirmed: stopFacts.confirmed, checkedAtUtc: new Date().toISOString(), detail: stopFacts.confirmed ? null : 'claude_process_stop_unconfirmed' });
    const native = protocolFailure === null && mapper.failure === null ? mapper.finish() : null;
    if (documents && native?.terminal === 'completed' && facts.exitCode === 0 && !cancelled && !outputFacts.reason && !facts.reason) {
      for (const item of await documents.evidence(options.context.cwd, finalText)) emit(mapper.documentEvidence(item));
      finalText = '';
    }
    const normalized = await normalizeClaudeResult({ sessionId: request.sessionId,
      native: native ? { sessionId: native.providerSessionId ?? request.sessionId, terminal: native.terminal, reason: native.reason, text: null, usage: native.usage, exitCode: native.exitCode, signal: native.signal, durationMs: native.durationMs } : null,
      process: { exitCode: facts.exitCode, signal: facts.signal, durationMs: null, timedOut: facts.reason === 'timed_out', cancelRequested: cancelled },
      lastEventSequence: mapper.watermark, observedUsage: mapper.usage, publishResult: options.publishResult });
    const protocolProblem = protocolFailure ?? mapper.failure;
    const settledResult: RuntimeExecutionResult = protocolProblem && !cancelled && facts.reason !== 'timed_out'
      ? { ...normalized.result, terminal: 'failed', reason: protocolProblem.reason } : normalized.result;
    terminal = true; resolveResult(settledResult); close();
  };
  const send = () => delivery ??= launchOnce().then(started => { void settle(started).catch(cause => { terminal = true; rejectResult(cause); close(); }); return { accepted: true as const, reason: null }; }, cause => { terminal = true; const problem = cause instanceof RuntimeError ? cause : failure('claude_process_start_failed'); void result.catch(() => undefined); rejectResult(problem); throw problem; });
  const cancel = async (): Promise<RuntimeCancelReceipt> => {
    if (terminal) return { accepted: false, reason: 'claude_execution_terminal' };
    cancelled = true;
    if (!launched) { terminal = true; const evidence = { schemaVersion: 1 as const, confirmed: false, checkedAtUtc: new Date().toISOString(), detail: 'claude_not_started' }; resolveStopped(evidence); resolveResult({ schemaVersion: 1, terminal: 'cancelled', reason: 'claude_cancelled', exitCode: null, signal: null, durationMs: null, usage: mapper.usage, lastEventSequence: mapper.watermark, providerSessionId: null }); close(); return { accepted: true, reason: null }; }
    const receipt = await (await launched).cancel(); return { accepted: receipt.accepted, reason: receipt.accepted ? null : 'claude_cancel_rejected' };
  };
  const stop = async (): Promise<RuntimeStopEvidence> => {
    if (!launched) { const value = { schemaVersion: 1 as const, confirmed: false, checkedAtUtc: new Date().toISOString(), detail: 'claude_not_started' }; resolveStopped(value); return value; }
    const value = await (await launched).stop(); const evidence = { schemaVersion: 1 as const, confirmed: value.confirmed, checkedAtUtc: new Date().toISOString(), detail: value.confirmed ? null : 'claude_process_stop_unconfirmed' }; resolveStopped(evidence); return evidence;
  };
  options.signal?.addEventListener('abort', () => { void cancel(); }, { once: true });
  return { send, cancel, stop, usage: async () => mapper.usage, events, result, stopped, recoveryRecording: Promise.resolve(null) };
}
