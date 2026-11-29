import { RuntimeError } from 'shiploop-core';
import type { RuntimeEvent, RuntimeUsageReport } from 'shiploop-core';

export interface CodexJsonlDecoderOptions {
  readonly maxLineBytes: number;
  readonly maxOutputBytes: number;
  readonly maxEvents: number;
  readonly queueSize: number;
}

export interface CodexStderrDiagnostic {
  readonly stream: 'stderr';
  readonly diagnostic: 'stderr_line';
  readonly text: string;
}

export type CodexDecodedValue = Record<string, unknown> | CodexStderrDiagnostic;

export class CodexProtocolError extends RuntimeError {
  constructor(reason: string) { super('protocol', reason); }
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function boundedToken(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) ? value : fallback;
}

function boundedText(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, 200) : fallback;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Incremental byte decoder. It never stores more than the current line and queue limits. */
export class CodexJsonlDecoder {
  private readonly options: CodexJsonlDecoderOptions;
  private pending: Record<'stdout' | 'stderr', Buffer> = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  private readonly queue: CodexDecodedValue[] = [];
  private readonly gaps: string[] = [];
  private outputBytes = 0;
  private eventCount = 0;
  private closed = false;

  constructor(options: CodexJsonlDecoderOptions) {
    if (!Number.isSafeInteger(options.maxLineBytes) || options.maxLineBytes < 1
      || !Number.isSafeInteger(options.maxOutputBytes) || options.maxOutputBytes < 1
      || !Number.isSafeInteger(options.maxEvents) || options.maxEvents < 1
      || !Number.isSafeInteger(options.queueSize) || options.queueSize < 1) {
      throw new CodexProtocolError('invalid_limits');
    }
    this.options = { ...options };
  }

  pushStdout(bytes: Uint8Array): void { this.accept('stdout', bytes); }
  pushStderr(bytes: Uint8Array): void { this.accept('stderr', bytes); }
  private accept(stream: 'stdout' | 'stderr', bytes: Uint8Array): void {
    try { this.push(stream, bytes); }
    catch (error) { this.closed = true; this.queue.length = 0; this.pending.stdout = Buffer.alloc(0); this.pending.stderr = Buffer.alloc(0); throw error; }
  }

  private push(stream: 'stdout' | 'stderr', bytes: Uint8Array): void {
    if (this.closed) throw new CodexProtocolError('consumer_closed');
    const chunk = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (this.outputBytes + chunk.length > this.options.maxOutputBytes) {
      this.gap('output_limit');
      throw new CodexProtocolError('output_limit');
    }
    this.outputBytes += chunk.length;
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      const lineLength = this.pending[stream].length + end - start;
      if (lineLength > this.options.maxLineBytes) {
        this.gap('line_limit');
        throw new CodexProtocolError('line_limit');
      }
      const part = chunk.subarray(start, end);
      this.pending[stream] = this.pending[stream].length === 0 ? Buffer.from(part) : Buffer.concat([this.pending[stream], part]);
      if (newline < 0) return;
      this.acceptLine(stream, this.pending[stream]);
      this.pending[stream] = Buffer.alloc(0);
      start = end + 1;
    }
  }

  private acceptLine(stream: 'stdout' | 'stderr', line: Uint8Array): void {
    if (this.queue.length >= this.options.queueSize) {
      this.gap('queue_backpressure');
      throw new CodexProtocolError('queue_backpressure');
    }
    let value: CodexDecodedValue;
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(line);
      if (stream === 'stderr') value = { stream, diagnostic: 'stderr_line', text: 'stderr received' };
      else {
        const parsed = JSON.parse(text) as unknown;
        const raw = object(parsed);
        if (raw === null) throw new Error('object_required');
        value = raw;
        this.eventCount += 1;
        if (this.eventCount > this.options.maxEvents) {
          this.gap('event_limit');
          throw new CodexProtocolError('event_limit');
        }
      }
    } catch (error) {
      if (error instanceof CodexProtocolError) throw error;
      this.gap('invalid_json');
      throw new CodexProtocolError('invalid_json');
    }
    this.queue.push(value);
  }

  finishStdout(): void {
    if (this.closed) throw new CodexProtocolError('consumer_closed');
    if (this.pending.stdout.length !== 0) {
      this.gap('truncated_line'); this.closed = true; this.queue.length = 0;
      this.pending.stdout = Buffer.alloc(0); this.pending.stderr = Buffer.alloc(0);
      throw new CodexProtocolError('truncated_line');
    }
  }
  finishStderr(): void {
    if (this.closed) throw new CodexProtocolError('consumer_closed');
    try {
      if (this.pending.stderr.length) {
        // Diagnostic fragments never become protocol frames or raw provider summaries.
        this.acceptLine('stderr', this.pending.stderr); this.pending.stderr = Buffer.alloc(0);
      }
    } catch (error) { this.close(); throw error; }
  }
  read(): CodexDecodedValue | null { return this.queue.shift() ?? null; }
  close(): void { this.closed = true; this.queue.length = 0; this.pending.stdout = Buffer.alloc(0); this.pending.stderr = Buffer.alloc(0); this.gap('consumer_closed'); }
  diagnostics(): readonly string[] { return [...this.gaps]; }
  private gap(value: string): void { if (this.gaps.length < 32) this.gaps.push(value); }
}

export interface CodexProjectionInput {
  readonly request: { readonly projectId: string; readonly sessionId: string; readonly invocationId: string };
  readonly eventIdentityPrefix: string;
  readonly maxDiagnostics?: number;
}

export interface CodexProjectedEvent {
  readonly event: RuntimeEvent;
  readonly nativeSessionId: string | null;
}

function itemOf(raw: Record<string, unknown>): Record<string, unknown> | null {
  return object(raw.item) ?? raw;
}

/** Maps only the verified Runtime vocabulary; native bodies are intentionally discarded. */
export function createCodexEventProjector(options: CodexProjectionInput) {
  let sequence = 0;
  let nativeSessionId: string | null = null;
  let terminal = false;
  let terminalState: 'completed' | 'failed' | 'conflict' | null = null;
  function markTerminal(state: 'completed' | 'failed'): void {
    terminal = true;
    if (terminalState === null) terminalState = state;
    else if (terminalState !== state) terminalState = 'conflict';
  }
  const diagnostics: string[] = [];
  const gaps: string[] = [];
  const seen = new Set<string>();
  const maxDiagnostics = Math.max(1, Math.min(32, options.maxDiagnostics ?? 32));
  const now = () => new Date().toISOString();
  const diagnostic = (code: string): CodexProjectedEvent => emit('diagnostic', {
    kind: 'diagnostic', code: boundedToken(code, 'codex_diagnostic'), message: code,
  });
  function emit(kind: RuntimeEvent['kind'], payload: RuntimeEvent['payload']): CodexProjectedEvent {
    sequence += 1;
    return { event: { schemaVersion: 1, eventId: `${options.eventIdentityPrefix}.${sequence}`, kind,
      sequence, occurredAtUtc: now(), payload }, nativeSessionId };
  }
  function addDiagnostic(code: string): void {
    if (diagnostics.length < maxDiagnostics) diagnostics.push(code.slice(0, 128));
  }
  function projectOne(value: Record<string, unknown>): CodexProjectedEvent | null {
    const type = typeof value.type === 'string' ? value.type : '';
    if (type === 'thread.started') {
      nativeSessionId = boundedToken(value.thread_id ?? value.threadId, 'native-session');
      return diagnostic('session_started');
    }
    if (type === 'turn.completed') {
      markTerminal('completed');
      const usage = object(value.usage);
      const report: RuntimeUsageReport = { basis: 'reported', inputTokens: numberOrNull(usage?.input_tokens),
        outputTokens: numberOrNull(usage?.output_tokens), costUsdMicros: null,
        completeness: usage === null ? 'unknown' : 'partial', accounting: 'incremental', coverage: 'reported' };
      return emit('usage', { kind: 'usage', usage: report });
    }
    if (type === 'turn.failed' || type === 'error') { markTerminal('failed'); return diagnostic('native_failure'); }
    if (type !== 'item.started' && type !== 'item.completed') {
      gaps.push('unknown_event'); addDiagnostic('unknown_event'); return diagnostic('unknown_event');
    }
    const item = itemOf(value);
    const itemType = typeof item?.type === 'string' ? item.type : '';
    const id = boundedToken(item?.id, `${itemType || 'item'}-${sequence + 1}`);
    const state = type === 'item.started' ? 'started' : 'completed';
    const identity = `${itemType}:${id}:${state}`;
    if (seen.has(identity)) return null;
    seen.add(identity);
    if (itemType === 'command_execution' || itemType === 'tool_call') {
      if (state === 'started') return emit('tool_started', { kind: 'tool_started', toolCallId: id, toolName: boundedToken(itemType, 'tool') });
      return emit('tool_finished', { kind: 'tool_finished', toolCallId: id, exitCode: numberOrNull(item?.exit_code ?? item?.exitCode), signal: null });
    }
    if (itemType === 'agent_message' || itemType === 'message') {
      if (state === 'completed') return emit('message', { kind: 'message', messageId: id, role: 'assistant', preview: 'model_message' });
      return null;
    }
    gaps.push('unknown_event'); addDiagnostic('unknown_item'); return diagnostic('unknown_item');
  }
  return {
    project: (values: readonly Record<string, unknown>[]): CodexProjectedEvent[] => values.map(projectOne).filter((v): v is CodexProjectedEvent => v !== null),
    diagnostics: () => [...diagnostics],
    gaps: () => [...new Set(gaps)],
    projectedTerminal: () => terminal,
    terminalState: () => terminalState,
    nativeSessionId: () => nativeSessionId,
  };
}
