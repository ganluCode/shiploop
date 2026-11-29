/** Command evidence producer for the existing sequenced Runtime -> Work Recorder channel.
 * Admission is not durable storage. The required Recorder owns publication/watermarks.
 * No stdout, argv, environment or prompt is returned in the ordinary metrics summary.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { WorkRecordingPublisher } from './work-recording-publish.js';
import type { WorkRecordingArtifactRef } from '../ports/work-recording.js';
import { StringDecoder } from 'node:string_decoder';
import type { RuntimeExecutionRequest, RuntimeEventPayload } from '../ports/runtime-execution.js';
import { RuntimeError } from '../ports/runtime-execution.js';
import type { CommandProcessHandle, CommandProcessResult } from '../ports/command-process.js';
import type { HarnessCommand } from './harness-commands.js';
import { createOutputRedactor } from './output-redaction.js';
import { harnessWithin } from './harness-control.js';

export interface HarnessCommandAuditOptions {
  readonly protectedValues: readonly string[];
  readonly maxOutputBytes: number;
  readonly timeoutMs: number;
  /** Synchronous bounded admission into the existing Runtime stream. No separate journal. */
  readonly publish: (event: RuntimeEventPayload) => boolean | void;
  /** Trusted Work Recording publisher; output bodies are never Runtime event text. */
  readonly publishBody: WorkRecordingPublisher['publishBody'];
  readonly requestStop: () => void;
  readonly nowMs?: () => number;
}
export interface HarnessCommandEvidence {
  readonly schemaVersion: 1;
  readonly projectId: string;
  readonly featureId: string;
  readonly runId: string | null;
  readonly taskId: string | null;
  readonly attemptId: string | null;
  readonly sessionId: string;
  readonly invocationId: string;
  readonly executionVersion: number;
  readonly commandDigest: string;
  readonly callId: string;
  readonly policyDigest: string;
  readonly permission: 'allowed' | 'denied';
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly reason: string | null;
  readonly durationMs: number | null;
  readonly observedBytes: number | null;
  readonly retainedBytes: number;
  readonly droppedBytes: number | null;
  readonly truncated: boolean;
  readonly redacted: boolean;
  readonly stopConfirmed: boolean | null;
  readonly outputRefs: Readonly<Partial<Record<'stdout' | 'stderr', WorkRecordingArtifactRef>>>;
}
const failure = (reason: string) => new RuntimeError('process', reason);
/** Only the Core command controller constructs this; permission is never model input. */
export function createHarnessCommandAudit(request: RuntimeExecutionRequest, options: HarnessCommandAuditOptions) {
  const { publish, requestStop } = options;
  const now = options.nowMs ?? Date.now;
  const maxBytes = Math.min(options.maxOutputBytes, request.limits.maxOutputBytes);
  const waitMs = Math.min(options.timeoutMs, request.limits.toolTimeoutMs ?? request.limits.timeoutMs);
  let secrets: readonly string[];
  try {
    if (!Array.isArray(options.protectedValues) || options.protectedValues.some(s => typeof s !== 'string')
      || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 8_388_608
      || !Number.isSafeInteger(waitMs) || waitMs < 1 || waitMs > 600_000
      || typeof publish !== 'function' || typeof options.publishBody !== 'function' || typeof requestStop !== 'function') throw new Error();
    secrets = Object.freeze([...options.protectedValues]); createOutputRedactor(secrets);
  } catch { throw failure('command_audit_configuration_invalid'); }
  // A private invocation key prevents offline guessing of secrets embedded in argv.
  const key = randomBytes(32);
  const digest = (value: unknown) => createHmac('sha256', key).update(JSON.stringify(value)).digest('hex');
  const work = request.identity.purpose === 'work' ? request.identity : null;
  const identity = Object.freeze({ schemaVersion: 1 as const, projectId: request.projectId, featureId: request.featureId,
    runId: work?.runId ?? null, taskId: work?.taskId ?? null, attemptId: work?.attemptId ?? null,
    sessionId: request.sessionId, invocationId: request.invocationId, executionVersion: request.executionVersion,
    policyDigest: request.workAccess!.policyDigest });
  let failed = false, retainedTotal = 0;
  const stop = () => {
    if (failed) return; failed = true;
    try { void Promise.resolve(requestStop()).catch(() => {}); } catch { /* Not a stop confirmation. */ }
  };
  const emit = (event: RuntimeEventPayload) => {
    if (failed) throw failure('command_audit_unavailable');
    try {
      const accepted: unknown = publish(Object.freeze(event));
      if (accepted === false || (accepted && typeof (accepted as PromiseLike<unknown>).then === 'function')) {
        if (accepted && typeof (accepted as PromiseLike<unknown>).then === 'function') void Promise.resolve(accepted).catch(() => {});
        throw new Error();
      }
    } catch { stop(); throw failure('command_audit_unavailable'); }
  };
  const base = (command: HarnessCommand, permission: 'allowed' | 'denied'): HarnessCommandEvidence => Object.freeze({ ...identity,
    commandDigest: digest([command.executable, command.argv, command.cwd]), callId: `command-${digest(command.commandId)}`,
    permission, exitCode: null, signal: null, reason: null, durationMs: null, observedBytes: null, retainedBytes: 0,
    droppedBytes: null, truncated: false, redacted: false, stopConfirmed: null, outputRefs: Object.freeze({}) });
  const finish = (evidence: HarnessCommandEvidence) => emit({ kind: 'tool_finished', toolCallId: evidence.callId,
    exitCode: evidence.exitCode, signal: evidence.signal, reason: evidence.reason, outputBytes: evidence.retainedBytes,
    output: JSON.stringify(evidence) });
  return {
    denied(command: HarnessCommand) {
      const evidence = Object.freeze({ ...base(command, 'denied'), reason: 'command_permission_denied' });
      finish(evidence);
    },
    async capture(command: HarnessCommand, start: (command: Readonly<HarnessCommand>) => Promise<CommandProcessHandle>): Promise<Readonly<HarnessCommandEvidence>> {
      if (failed) throw failure('command_audit_unavailable');
      const initial = base(command, 'allowed'), startedAt = now(), deadline = Date.now() + waitMs;
      emit({ kind: 'tool_started', toolCallId: initial.callId, toolName: 'execute_command', input: JSON.stringify(initial) });
      let handle: CommandProcessHandle | undefined, retained = 0, observed = 0, redacted = false;
      const streams = { stdout: { decoder: new StringDecoder('utf8'), redactor: createOutputRedactor(secrets) },
        stderr: { decoder: new StringDecoder('utf8'), redactor: createOutputRedactor(secrets) } };
      const remaining = () => Math.max(0, deadline - Date.now());
      const bodies = { stdout: '', stderr: '' };
      const text = (stream: 'stdout' | 'stderr', value: string) => {
        redacted ||= value.includes('[REDACTED]');
        bodies[stream] += value;
      };
      try {
        // Do not retry an uncertain launch. Keep watching its late rejection too.
        const starting = Promise.resolve(start(command));
        void starting.then(late => { if (failed) void late.cancel().catch(() => {}); }, () => {});
        handle = await harnessWithin(starting, remaining(), 'command_audit_start_failed');
        const h = handle;
        // Attach before consuming output: result and pipe draining proceed concurrently.
        const result = h.result.then(value => ({ ok: true as const, value }), () => ({ ok: false as const }));
        const consume = async () => {
          for await (const output of h.output) {
            if (Date.now() >= deadline || failed) throw new Error();
            if (!['stdout','stderr'].includes(output.stream) || !(output.bytes instanceof Uint8Array)) throw new Error();
            observed += output.bytes.byteLength;
            if (!Number.isSafeInteger(observed)) throw new Error();
            const bytes = output.bytes.subarray(0, Math.max(0, maxBytes - retainedTotal));
            retained += bytes.length; retainedTotal += bytes.length;
            const state = streams[output.stream]; text(output.stream, state.redactor.feed(state.decoder.write(Buffer.from(bytes))));
          }
          for (const stream of ['stdout','stderr'] as const) {
            const s = streams[stream]; text(stream, s.redactor.feed(s.decoder.end()) + s.redactor.end());
          }
        };
        const [settled] = await harnessWithin(Promise.all([result, consume()]), remaining(), 'command_audit_output_failed');
        if (!settled.ok) throw new Error();
        const value: CommandProcessResult = settled.value;
        if (!Number.isSafeInteger(value.outputBytes) || value.outputBytes < 0
          || !Number.isSafeInteger(value.droppedOutputBytes) || value.droppedOutputBytes < 0
          || value.outputBytes !== observed || typeof value.stop?.confirmed !== 'boolean'
          || (value.exitCode !== null && (!Number.isSafeInteger(value.exitCode) || value.exitCode < 0))
          || (value.signal !== null && !/^SIG[A-Z0-9]{1,20}$/.test(value.signal))
          || (value.reason !== null && !['missing_command','permission_denied','spawn_failed','cancelled','timed_out',
            'output_overflow','supervisor_lost','consumer_closed'].includes(value.reason))) throw new Error();
        const durationMs = Math.max(0, now() - startedAt);
        const outputRefs: Partial<Record<'stdout' | 'stderr', WorkRecordingArtifactRef>> = {};
        for (const stream of ['stdout', 'stderr'] as const) {
          if (!bodies[stream]) continue;
          const content = Buffer.from(bodies[stream], 'utf8');
          const expectedHash = createHash('sha256').update(content).digest('hex');
          const publication = await harnessWithin(Promise.resolve().then(() => options.publishBody({ projectId: request.projectId, kind: stream,
            mediaType: 'text/plain', locator: `sessions/${request.sessionId}/commands/${initial.callId}/${stream}.txt`, expectedHash,
            content: (function* () { for (let i = 0; i < content.length; i += 1024) yield content.subarray(i, i + 1024); })() })),
            remaining(), 'command_audit_unavailable').catch(() => { throw failure('command_audit_unavailable'); });
          if (publication.status !== 'complete' || !publication.ref || publication.ref.contentHash !== expectedHash
            || publication.ref.sizeBytes !== content.length) throw failure('command_audit_unavailable');
          outputRefs[stream] = Object.freeze({ ...publication.ref });
        }
        const total = observed + value.droppedOutputBytes;
        const evidence = Object.freeze({ ...initial, outputRefs: Object.freeze(outputRefs), exitCode: value.exitCode, signal: value.signal, reason: value.reason,
          durationMs, observedBytes: total, retainedBytes: retained,
          droppedBytes: total - retained, truncated: total > retained, redacted, stopConfirmed: value.stop.confirmed });
        finish(evidence); return evidence;
      } catch (error) {
        const reason = error instanceof RuntimeError && error.reason === 'command_audit_unavailable'
          ? 'command_audit_unavailable' : handle ? 'command_audit_output_failed' : 'command_audit_start_failed';
        try { emit({ kind: 'diagnostic', code: reason, message: 'Required command evidence incomplete' });
          finish(Object.freeze({ ...initial, reason, durationMs: Math.max(0, now() - startedAt), retainedBytes: retained,
            truncated: true, redacted })); } catch { /* Never publish the original exception or buffered raw tail. */ }
        stop(); if (handle) void handle.cancel().catch(() => {});
        throw failure(reason);
      }
    },
  };
}
