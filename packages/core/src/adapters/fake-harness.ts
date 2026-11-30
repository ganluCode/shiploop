/** Test-only in-memory Harness v2. No filesystem, provider, credential or process access. */
import { createHarnessPreparation } from '../application/harness-preparation.js';
import type { HarnessPreparationOptions } from '../application/harness-preparation.js';
import type { HarnessAdapter, HarnessCapabilities, HarnessHandle } from '../ports/harness-runtime.js';
import { collectFakeRuntimeGateRefs, validateFakeRuntimeScript } from '../ports/fake-runtime-script.js';
import type { FakeRuntimeScriptUsage } from '../ports/fake-runtime-script.js';
import { RuntimeError } from '../ports/runtime-execution.js';
import type { RuntimeEvent, RuntimeEventPayload, RuntimeExecutionResult, RuntimeStopEvidence, RuntimeUsageReport } from '../ports/runtime-execution.js';
import type { FakeRuntimeGate } from './fake-runtime.js';

export const FAKE_HARNESS_CAPABILITIES: HarnessCapabilities = Object.freeze({ initialInput: 'supported', cancel: 'supported',
  stop: 'supported', usage: 'supported', permissions: Object.freeze({}), isolation: Object.freeze({ trusted_project: 'supported' }),
  recovery: Object.freeze({ conversation: 'unsupported', checkpoint: 'unsupported' }) });
export interface FakeHarnessOptions {
  readonly script: unknown;
  readonly resolve: HarnessPreparationOptions['resolve'];
  readonly gates?: Readonly<Record<string, FakeRuntimeGate>>;
  /** Controlled observation clock; deadline scheduling remains in the existing scope. */
  readonly now?: () => string;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}
function synthetic(value: FakeRuntimeScriptUsage | null): RuntimeUsageReport | null {
  return value === null ? null : Object.freeze({ inputTokens: value.inputTokens, outputTokens: value.outputTokens, costUsdMicros: value.costUsdMicros, basis: 'synthetic', accounting: 'cumulative' });
}
export function createFakeHarness(options: FakeHarnessOptions): { adapter: HarnessAdapter; capabilities: HarnessCapabilities; files: ReadonlyMap<string, string> } {
  const script = validateFakeRuntimeScript(options.script);
  const gates = { ...options.gates };
  const now = options.now ?? (() => new Date().toISOString());
  for (const name of collectFakeRuntimeGateRefs(script)) {
    if (!Object.hasOwn(gates, name) || typeof gates[name]?.wait !== 'function') throw new RuntimeError('configuration', 'fake_gate_missing');
  }
  // tool_command is the legacy real-process operation, never silently simulated here.
  if (script.steps.some(step => step.op === 'tool_command')) throw new RuntimeError('configuration', 'fake_real_tool_unsupported');
  const preparation = createHarnessPreparation({ capabilities: FAKE_HARNESS_CAPABILITIES, environmentNames: [], resolve: options.resolve });
  const handles = new WeakMap<object, HarnessHandle>();
  const files = new Map<string, string>();
  const adapter: HarnessAdapter = {
    prepare: value => preparation.prepare(value),
    async start(prepared) {
      const context = preparation.context(prepared, prepared.request);
      const existing = handles.get(prepared); if (existing) return existing;
      const request = prepared.request;
      const result = deferred<RuntimeExecutionResult>(); const stopped = deferred<RuntimeStopEvidence>();
      const aborted = deferred<void>();
      const signal = deferred<void>();
      let wake = signal; let consumed = false; let ended = false; let sent = false; let cancelled = false; let settled = false;
      let cancelAccepted = false;
      let sequence = 0; let bytes = 0; let outputCount = 0; let usage: RuntimeUsageReport | null = null;
      const queue: RuntimeEvent[] = [];
      let reordered: RuntimeEvent | undefined;
      const lifecycle = script.lifecycle;
      const publish = (event: RuntimeEvent) => {
        bytes += Buffer.byteLength(JSON.stringify(event)); outputCount++;
        if (bytes > request.limits.maxOutputBytes || outputCount > request.limits.maxEvents) throw new RuntimeError('process', 'fake_output_limit');
        queue.push(Object.freeze(event)); wake.resolve(); wake = deferred<void>();
      };
      const emit = (payload: RuntimeEventPayload) => {
        const n = ++sequence;
        const event: RuntimeEvent = { schemaVersion: 1, eventId: `fake.${n}`, sequence: n, kind: payload.kind, occurredAtUtc: now(), payload: Object.freeze(payload) };
        if (lifecycle?.events?.drop?.includes(n)) return;
        if (lifecycle?.events?.reorderAt === n) { reordered = event; return; }
        publish(event);
        if (lifecycle?.events?.duplicate?.includes(n)) publish(event);
        if (reordered) { publish(reordered); reordered = undefined; }
      };
      const wait = async (name?: string) => {
        if (name) await Promise.race([gates[name]!.wait(), aborted.promise]);
      };
      const finish = (value: RuntimeExecutionResult) => { if (!settled) { settled = true; result.resolve(Object.freeze(value)); } };
      const close = () => { ended = true; wake.resolve(); };
      const cancelledResult = (): RuntimeExecutionResult => ({ schemaVersion: 1, terminal: 'cancelled', reason: 'cancelled', exitCode: null,
        signal: null, durationMs: null, usage, lastEventSequence: sequence });
      const stopEvidence = (): RuntimeStopEvidence => ({ schemaVersion: 1, confirmed: lifecycle?.stopped?.unconfirmed !== true,
        checkedAtUtc: now(), detail: lifecycle?.stopped?.unconfirmed ? 'fake_stop_unknown' : null });
      async function run() {
        let failure: string | null = null;
        try {
          for (const step of script.steps) {
            if (cancelled) break;
            switch (step.op) {
              case 'await_gate': await wait(step.name); break;
              case 'read_input':
                if (step.purpose !== request.prompt.purpose && step.purpose !== request.inputManifest.purpose) throw new RuntimeError('permission', 'fake_input_unavailable');
                // Body already resolved and digest-checked by preparation.
                void context.prompt; void context.inputManifest; break;
              case 'write_file': {
                const total = [...files].reduce((n, [path, body]) => n + (path === step.path ? 0 : Buffer.byteLength(body)), Buffer.byteLength(step.content));
                if (total > 1048576) throw new RuntimeError('process', 'fake_memory_limit');
                files.set(step.path, step.content); break;
              }
              case 'read_file': if (!files.has(step.path)) throw new RuntimeError('process', 'fake_file_missing'); break;
              case 'message': emit({ kind: 'message', messageId: `message.${sequence+1}`, role: step.role, preview: step.text, text: step.text }); break;
              case 'tool': {
                const id = `tool.${sequence+1}`; emit({ kind: 'tool_started', toolCallId: id, toolName: step.name });
                emit({ kind: 'tool_finished', toolCallId: id, exitCode: step.exitCode, signal: null }); break;
              }
              case 'usage': usage = synthetic(step); emit({ kind: 'usage', usage: usage! }); break;
              case 'fail': failure = step.reason; break;
              case 'raise': throw new RuntimeError('process', 'internal_error');
              case 'tool_command': throw new RuntimeError('configuration', 'fake_real_tool_unsupported');
            }
            if (failure) break;
          }
          if (reordered) { publish(reordered); reordered = undefined; }
        } catch (error) { failure = error instanceof RuntimeError ? error.reason : 'internal_error'; }
        // Each observation has an independent gate; stream exhaustion never settles result.
        const closeEvents = async () => { await wait(lifecycle?.events?.endGate); close(); };
        const settleResult = async () => {
          await wait(lifecycle?.result?.gate);
          finish(cancelled ? cancelledResult() : failure ? { schemaVersion: 1, terminal: 'failed', reason: failure,
            exitCode: null, signal: null, durationMs: null, usage, lastEventSequence: sequence }
            : { ...script.result, schemaVersion: 1, terminal: (lifecycle?.result?.terminalOverride ?? script.result.terminal) as RuntimeExecutionResult['terminal'],
              usage: synthetic(script.result.usage), lastEventSequence: sequence });
        };
        // Stop is evidence about the memory worker, independent of delayed result/event delivery.
        const settleStopped = async () => { await wait(lifecycle?.stopped?.gate); stopped.resolve(stopEvidence()); };
        await Promise.all([closeEvents(), settleResult(), settleStopped()]);
      }
      const interrupt = () => {
        if (!cancelled) { cancelled = true; aborted.resolve(); }
        if (!sent) { finish(cancelledResult()); close(); stopped.resolve(stopEvidence()); }
      };
      const handle: HarnessHandle = {
        async send() {
          if (sent) return { accepted: true, reason: null };
          if (settled || cancelled) return { accepted: false, reason: 'execution_terminal' };
          sent = true; void run(); return { accepted: true, reason: null };
        },
        async cancel() {
          if (settled) return { accepted: false, reason: 'execution_terminal' };
          if (!lifecycle?.cancel?.acceptOnly || cancelAccepted) interrupt();
          cancelAccepted = true;
          return { accepted: true, reason: null };
        },
        async stop() { interrupt(); return stopped.promise; },
        result: result.promise, stopped: stopped.promise,
        async usage() { return usage === null ? null : Object.freeze({ ...usage }); },
        events: { async *[Symbol.asyncIterator]() {
          if (consumed) throw new RuntimeError('protocol', 'events_already_consumed'); consumed = true;
          while (true) {
            while (queue.length) yield queue.shift()!;
            if (ended) return;
            await wake.promise;
          }
        } },
      };
      handles.set(prepared, handle); return handle;
    },
  };
  return { adapter, capabilities: FAKE_HARNESS_CAPABILITIES, files };
}
