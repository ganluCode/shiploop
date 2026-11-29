import type { HarnessCapabilities, HarnessHandle } from '../ports/harness-runtime.js';
import type { RuntimeExecutionRequest, RuntimeExecutionResult, RuntimeStopEvidence, RuntimeUsageReport, RuntimeCancelReceipt } from '../ports/runtime-execution.js';
import { classifyRuntimeEvent, RuntimeError, validateRuntimeExecutionResult, validateRuntimeCancelReceipt, validateRuntimeStopEvidence, validateRuntimeUsageReport } from '../ports/runtime-execution.js';

/** Control observation bound, independent of session and tool execution budgets. */
export const HARNESS_CONTROL_WAIT_MS = 1000;
export async function harnessWithin<T>(work: Promise<T>, ms: number, reason: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new RuntimeError('timeout', reason)), Math.max(0, ms));
    })]);
  } finally { clearTimeout(timer); }
}

/** No process signals or business writes. Only the trusted adapter can verify its resources. */
export function controlHarness(request: RuntimeExecutionRequest, handle: HarnessHandle, startedAt: number, capabilities: HarnessCapabilities): HarnessHandle {
  const deadline = startedAt + request.limits.timeoutMs;
  const remaining = () => Math.max(0, deadline - Date.now());
  let terminal = false;
  let usage: RuntimeUsageReport | null = null;
  let watermark: number | null = null;
  let cancellation: Promise<RuntimeCancelReceipt> | undefined;
  let stopping: Promise<RuntimeStopEvidence> | undefined;
  let resolveResult!: (value: RuntimeExecutionResult) => void;
  let rejectResult!: (error: unknown) => void;
  let resolveStopped!: (value: RuntimeStopEvidence) => void;
  let stopSettled = false;
  let stopConfirmed = false;
  const tools = new Map<string, ReturnType<typeof setTimeout>>();
  const result = new Promise<RuntimeExecutionResult>((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
  const stopped = new Promise<RuntimeStopEvidence>(resolve => { resolveStopped = resolve; });
  void result.catch(() => undefined);
  const unknown = (detail: string): RuntimeStopEvidence => ({ schemaVersion: 1, confirmed: false, checkedAtUtc: new Date().toISOString(), detail });
  function settleStop(value: RuntimeStopEvidence) {
    if (stopSettled) return;
    stopSettled = true; stopConfirmed = value.confirmed; clearTimeout(stopTimer);
    if (stopConfirmed) { clearToolTimers(); if (terminal) clearTimeout(sessionTimer); }
    resolveStopped(value);
  }
  function stop(): Promise<RuntimeStopEvidence> {
    if (!stopping) {
      stopping = capabilities.stop !== 'supported' ? Promise.resolve(unknown('stop_capability_unknown'))
        : harnessWithin(Promise.resolve().then(() => handle.stop()).then(validateRuntimeStopEvidence), HARNESS_CONTROL_WAIT_MS, 'stop_wait_timeout')
        .catch(error => unknown(error instanceof RuntimeError && error.reason === 'stop_wait_timeout' ? 'stop_wait_timeout' : 'stop_control_failed'));
      void stopping.then(settleStop);
    }
    return stopping;
  }
  function clearToolTimers() {
    for (const timer of tools.values()) clearTimeout(timer);
    tools.clear();
  }
  function clearExecutionTimers() {
    clearTimeout(sessionTimer); clearToolTimers();
  }
  function finish(value: RuntimeExecutionResult) {
    if (terminal) return;
    terminal = true;
    if (stopConfirmed) clearTimeout(sessionTimer);
    resolveResult(value);
  }
  function timeout(reason: string) {
    clearExecutionTimers();
    if (!terminal) finish({ schemaVersion: 1, terminal: 'timed_out', reason, exitCode: null, signal: null,
      durationMs: Math.max(0, Date.now() - startedAt), usage, lastEventSequence: watermark });
    if (!stopConfirmed) void stop();
  }
  const sessionTimer = setTimeout(() => timeout('session_deadline'), remaining());
  // Passive observation is also finite. It never treats exit/idle or a missing PID as proof.
  const stopTimer = setTimeout(() => settleStop(unknown('stop_wait_timeout')), remaining() + HARNESS_CONTROL_WAIT_MS);
  void Promise.resolve(handle.result).then(value => {
    if (terminal) return;
    const checked = validateRuntimeExecutionResult(value);
    if (checked.terminal === 'completed' && Date.now() >= deadline) {
      finish({ ...checked, terminal: 'timed_out', reason: 'session_deadline' });
      clearExecutionTimers();
      if (!stopConfirmed) void stop();
    } else finish(checked);
  }).catch(error => {
    if (!terminal) { terminal = true; if (stopConfirmed) clearTimeout(sessionTimer); rejectResult(error); }
  });
  void Promise.resolve(handle.stopped).then(value => {
    try { settleStop(capabilities.stop === 'supported' ? validateRuntimeStopEvidence(value) : unknown('stop_capability_unknown')); }
    catch { settleStop(unknown('invalid_stop_evidence')); }
  }, () => settleStop(unknown('stop_observation_failed')));
  function cancel(): Promise<RuntimeCancelReceipt> {
    if (cancellation) return cancellation;
    if (terminal) return Promise.resolve({ accepted: false, reason: 'execution_terminal' });
    cancellation = capabilities.cancel !== 'supported'
      ? Promise.resolve({ accepted: false, reason: 'cancel_capability_unavailable' })
      : harnessWithin(Promise.resolve().then(() => handle.cancel()).then(validateRuntimeCancelReceipt), HARNESS_CONTROL_WAIT_MS, 'cancel_wait_timeout');
    void cancellation.catch(() => undefined);
    return cancellation;
  }
  return { ...handle, result, stopped, cancel, stop,
    get nativeSession() { return handle.nativeSession; },
    send: () => harnessWithin(Promise.resolve().then(() => handle.send()), remaining(), 'session_deadline'),
    async usage() {
      const value = await harnessWithin(Promise.resolve().then(() => handle.usage()), remaining(), 'session_deadline');
      usage = value === null ? null : validateRuntimeUsageReport(value);
      return usage;
    },
    events: {
      async *[Symbol.asyncIterator]() {
        const iterator = handle.events[Symbol.asyncIterator]();
        let failed = false;
        try {
          while (true) {
            const item = await harnessWithin(Promise.resolve().then(() => iterator.next()), remaining(), 'session_deadline');
            if (item.done) return;
            const classified = classifyRuntimeEvent(item.value);
            if (classified.outcome === 'valid') {
              const event = classified.event;
              watermark = Math.max(watermark ?? 0, event.sequence);
              if (event.payload.kind === 'usage') usage = event.payload.usage;
              if (!stopConfirmed && event.payload.kind === 'tool_started' && request.limits.toolTimeoutMs !== undefined && !tools.has(event.payload.toolCallId)) {
                tools.set(event.payload.toolCallId, setTimeout(() => timeout('tool_timeout'), request.limits.toolTimeoutMs));
              }
              if (event.payload.kind === 'tool_finished') {
                clearTimeout(tools.get(event.payload.toolCallId)); tools.delete(event.payload.toolCallId);
              }
            }
            yield item.value;
          }
        } catch (error) {
          failed = true;
          throw error;
        } finally {
          if (iterator.return) {
            try { await harnessWithin(Promise.resolve().then(() => iterator.return!()), HARNESS_CONTROL_WAIT_MS, 'events_close_timeout'); }
            catch (error) { if (!failed) throw error; }
          }
        }
      },
    },
  };
}
