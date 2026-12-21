import { RuntimeError } from 'shiploop-core';
import type { RuntimeEvent, RuntimeExecutionResult, RuntimeUsageReport } from 'shiploop-core';

import { normalizeClaudeUsage } from './claude-result-normalization.js';

/** Claude Code stream-json is newline-delimited UTF-8. Limits are deliberately
 * independent from the Core evidence recorder so a producer cannot grow its
 * framing buffer before Recorder admission. */
export const CLAUDE_STREAM_MAX_RECORD_BYTES = 64 * 1024;
export const CLAUDE_STREAM_MAX_EVENTS = 10_000;
export const CLAUDE_STREAM_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const DIAGNOSTIC_MAX = 200;

function protocol(reason: string): RuntimeError { return new RuntimeError('protocol', reason); }
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function token(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) throw protocol(`claude_invalid_${field}`);
  return value;
}
function text(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.slice(0, DIAGNOSTIC_MAX);
}

export interface ClaudeStreamDecoderOptions { readonly maxRecordBytes?: number }
export class ClaudeStreamDecoder {
  private pending = Buffer.alloc(0);
  private readonly maxRecordBytes: number;
  constructor(options: ClaudeStreamDecoderOptions = {}) {
    this.maxRecordBytes = options.maxRecordBytes ?? CLAUDE_STREAM_MAX_RECORD_BYTES;
    if (!Number.isSafeInteger(this.maxRecordBytes) || this.maxRecordBytes < 1 || this.maxRecordBytes > CLAUDE_STREAM_MAX_RECORD_BYTES) throw protocol('claude_record_limit_invalid');
  }
  *push(bytes: Uint8Array): Generator<unknown> {
    const chunk = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      const length = this.pending.length + end - start;
      if (length > this.maxRecordBytes) throw protocol('claude_record_overflow');
      const part = chunk.subarray(start, end);
      this.pending = this.pending.length === 0 ? Buffer.from(part) : Buffer.concat([this.pending, part], length);
      if (newline < 0) return;
      let value: unknown;
      try {
        const line = new TextDecoder('utf-8', { fatal: true }).decode(this.pending);
        if (line.trim().length === 0) { this.pending = Buffer.alloc(0); start = end + 1; continue; }
        value = JSON.parse(line);
      } catch { throw protocol('claude_invalid_record'); }
      this.pending = Buffer.alloc(0);
      yield value;
      start = end + 1;
    }
  }
  finish(): void {
    if (this.pending.length === 0) return;
    let line: string;
    try { line = new TextDecoder('utf-8', { fatal: true }).decode(this.pending); }
    catch { throw protocol('claude_invalid_utf8'); }
    if (/^\s*$/.test(line)) { this.pending = Buffer.alloc(0); return; }
    throw protocol('claude_truncated_record');
  }
}

export interface ClaudeStreamRequestIdentity {
  readonly projectId: string; readonly sessionId: string; readonly invocationId: string; readonly executionVersion: number;
}
export interface ClaudeStreamMapperOptions {
  readonly request: ClaudeStreamRequestIdentity;
  readonly eventIdentityPrefix: string;
  readonly maxEvents?: number;
  readonly maxOutputBytes?: number;
}
export interface ClaudeMappedRecord { readonly events: readonly RuntimeEvent[]; readonly result: RuntimeExecutionResult | null }

/** Maps only observed native facts. EOF, assistant text, and tool completion do
 * not manufacture a Core terminal result. */
export class ClaudeStreamMapper {
  private readonly request: ClaudeStreamRequestIdentity;
  private readonly prefix: string;
  private readonly maxEvents: number;
  private readonly maxOutputBytes: number;
  private nativeSessionId: string | null = null;
  private sequence = 0;
  private bytes = 0;
  private terminal: RuntimeExecutionResult | null = null;
  private firstError: RuntimeError | null = null;
  private readonly seenTools = new Set<string>();
  private readonly messageUsage = new Map<string, RuntimeUsageReport>();
  private finalUsage: RuntimeUsageReport | null = null;
  constructor(options: ClaudeStreamMapperOptions) {
    this.request = options.request; this.prefix = token(options.eventIdentityPrefix, 'identity_prefix');
    this.maxEvents = options.maxEvents ?? CLAUDE_STREAM_MAX_EVENTS; this.maxOutputBytes = options.maxOutputBytes ?? CLAUDE_STREAM_MAX_OUTPUT_BYTES;
    if (!Number.isSafeInteger(this.maxEvents) || this.maxEvents < 1 || this.maxEvents > CLAUDE_STREAM_MAX_EVENTS) throw protocol('claude_event_limit_invalid');
    if (!Number.isSafeInteger(this.maxOutputBytes) || this.maxOutputBytes < 1 || this.maxOutputBytes > CLAUDE_STREAM_MAX_OUTPUT_BYTES) throw protocol('claude_output_limit_invalid');
  }
  get watermark(): number { return this.sequence; }
  documentEvidence(item: { code: string; message: string }) {
    return this.event('diagnostic', { kind: 'diagnostic', code: item.code, message: item.message });
  }
  get failure(): RuntimeError | null { return this.firstError; }
  get usage(): RuntimeUsageReport | null {
    return normalizeClaudeUsage({ sessionId: this.nativeSessionId ?? this.request.sessionId,
      observations: [...this.messageUsage].map(([key, usage]) => ({ key, kind: 'message' as const, usage })),
      final: this.finalUsage ? { key: 'native-final', usage: this.finalUsage } : null }).usage;
  }
  private readUsage(value: unknown, final: boolean): RuntimeUsageReport | null {
    if (!object(value)) return null;
    const count = (key: string): number | null => {
      const valueAtKey = value[key];
      if (valueAtKey === undefined || valueAtKey === null) return null;
      if (!Number.isSafeInteger(valueAtKey) || Number(valueAtKey) < 0) throw protocol('claude_usage_invalid');
      return Number(valueAtKey);
    };
    const inputTokens = count('input_tokens'), outputTokens = count('output_tokens');
    const cacheReadTokens = count('cache_read_input_tokens'), cacheWriteTokens = count('cache_creation_input_tokens');
    if ([inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens].every(value => value === null)) return null;
    return { basis: 'reported', inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsdMicros: null,
      accounting: final ? 'cumulative' : 'incremental', coverage: final ? 'reported' : 'partial' };
  }
  accept(value: unknown): ClaudeMappedRecord {
    try { return this.acceptChecked(value); } catch (error) {
      const failure = error instanceof RuntimeError ? error : protocol('claude_protocol_failed');
      if (this.firstError === null) this.firstError = failure;
      throw failure;
    }
  }
  private acceptChecked(value: unknown): ClaudeMappedRecord {
    if (!object(value)) throw protocol('claude_record_object_required');
    const type = typeof value.type === 'string' ? value.type : '';
    if (type === 'system' && value.subtype === 'init') {
      const id = token(value.session_id, 'session_id');
      if (this.nativeSessionId !== null && id !== this.nativeSessionId) throw protocol('claude_session_identity_conflict');
      this.nativeSessionId = id;
      return { events: [this.event('diagnostic', { kind: 'diagnostic', code: 'claude.session_started', message: 'native session started' })], result: null };
    }
    if (this.nativeSessionId === null) throw protocol('claude_session_missing');
    if (value.session_id !== undefined && value.session_id !== this.nativeSessionId) throw protocol('claude_session_identity_conflict');
    if (type === 'result') return this.resultRecord(value);
    if (type === 'assistant') return this.assistantRecord(value);
    if (type === 'user') return this.userRecord(value);
    if (type === 'permission' || type === 'permission_request' || type === 'permission_response') {
      const decision = value.decision ?? value.permission_decision;
      if (decision !== 'allow' && decision !== 'deny' && decision !== 'ask') throw protocol('claude_permission_field_invalid');
      return { events: [this.event('diagnostic', { kind: 'diagnostic', code: `claude.permission.${decision}`, message: `permission ${decision}` })], result: null };
    }
    if (type === 'stream_event' || type === 'rate_limit_event' || type === 'status') return { events: [], result: null };
    if (type === 'error' || type === 'result_error') throw protocol('claude_unknown_terminal');
    // Unknown non-terminal records are bounded diagnostics and never expose body.
    return { events: [this.event('diagnostic', { kind: 'diagnostic', code: 'claude.unknown_event', message: 'unknown non-terminal event' })], result: null };
  }
  private assistantRecord(value: Record<string, unknown>): ClaudeMappedRecord {
    const message = object(value.message) ? value.message : value;
    const id = token(message.id ?? value.message_id ?? `message-${this.sequence + 1}`, 'message_id');
    const observedUsage = this.readUsage(message.usage, false);
    if (observedUsage) {
      if (!this.messageUsage.has(id) && this.messageUsage.size >= this.maxEvents) throw protocol('claude_event_limit');
      this.messageUsage.set(id, observedUsage);
    }
    const role = message.role === 'user' ? 'user' : 'assistant';
    const content = Array.isArray(message.content) ? message.content : [{ type: 'text', text: message.text }];
    const events: RuntimeEvent[] = [];
    let textBody = '';
    for (const item of content) {
      if (!object(item)) continue;
      if (item.type === 'text') textBody += typeof item.text === 'string' ? item.text : '';
      if (item.type === 'tool_use') {
        const toolId = token(item.id, 'tool_id'); const name = token(item.name, 'tool_name');
        this.seenTools.add(toolId);
        events.push(this.event('tool_started', { kind: 'tool_started', toolCallId: toolId, toolName: name, input: JSON.stringify(item.input ?? {}) }));
      }
    }
    if (textBody.length > 0) events.unshift(this.event('message', { kind: 'message', messageId: id, role, preview: textBody.slice(0, 200), text: textBody }));
    return { events: this.account(events), result: null };
  }
  private userRecord(value: Record<string, unknown>): ClaudeMappedRecord {
    const message = object(value.message) ? value.message : value; const content = Array.isArray(message.content) ? message.content : [];
    const events: RuntimeEvent[] = [];
    for (const item of content) if (object(item) && item.type === 'tool_result') {
      const id = token(item.tool_use_id, 'tool_id'); if (!this.seenTools.has(id)) throw protocol('claude_tool_identity_unknown');
      const failed = item.is_error === true; const output = typeof item.content === 'string' ? item.content : JSON.stringify(item.content ?? '');
      events.push(this.event('tool_finished', { kind: 'tool_finished', toolCallId: id, exitCode: failed ? 1 : 0, signal: null, reason: failed ? 'tool_failed' : null, output: output.slice(0, 65_536) }));
    }
    return { events: this.account(events), result: null };
  }
  private resultRecord(value: Record<string, unknown>): ClaudeMappedRecord {
    if (this.terminal !== null) throw protocol('claude_duplicate_terminal');
    if (value.subtype !== 'success' && value.subtype !== 'error' && value.subtype !== 'cancelled') throw protocol('claude_unknown_terminal');
    if (typeof value.result !== 'string') throw protocol('claude_terminal_requires_result');
    this.finalUsage = this.readUsage(value.usage, true);
    const terminal = value.subtype === 'success' ? 'completed' : value.subtype === 'cancelled' ? 'cancelled' : 'failed';
    this.terminal = { schemaVersion: 1, terminal, reason: terminal === 'completed' ? null : 'claude_native_result_error', exitCode: typeof value.exit_code === 'number' ? value.exit_code : null, signal: null, durationMs: typeof value.duration_ms === 'number' ? value.duration_ms : null, usage: this.usage, lastEventSequence: this.sequence, providerSessionId: this.nativeSessionId };
    return { events: [this.event('diagnostic', { kind: 'diagnostic', code: `claude.lifecycle.${terminal}`, message: 'native terminal observed' })], result: this.terminal };
  }
  private account(events: RuntimeEvent[]): RuntimeEvent[] { for (const event of events) { this.bytes += Buffer.byteLength(JSON.stringify(event), 'utf8'); if (this.bytes > this.maxOutputBytes) throw protocol('claude_output_overflow'); } return events; }
  private event<K extends RuntimeEvent['kind']>(kind: K, payload: Extract<RuntimeEvent['payload'], { readonly kind: K }>): RuntimeEvent { if (this.sequence >= this.maxEvents) throw protocol('claude_event_limit'); this.sequence += 1; const normalized = payload; return { schemaVersion: 1, eventId: `${this.prefix}.${this.sequence}`, kind, sequence: this.sequence, occurredAtUtc: new Date().toISOString(), payload: normalized }; }
  finish(): RuntimeExecutionResult | null { return this.terminal; }
}

/** stderr is diagnostic metadata only; its provider text is never returned. */
export function mapClaudeStderr(_stderr: unknown): { readonly code: 'claude_stderr'; readonly message: 'stderr received' } { return { code: 'claude_stderr', message: 'stderr received' }; }
