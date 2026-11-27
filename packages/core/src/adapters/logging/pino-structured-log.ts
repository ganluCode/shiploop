import pino from 'pino';
import type { Writable } from 'node:stream';
import { createStructuredLogger } from '../../application/structured-log.js';
import { LOG_LEVELS } from '../../ports/structured-log.js';
import type { LogLevel, StructuredLogger } from '../../ports/structured-log.js';

export interface PinoLogStatus {
  readonly queued: number; readonly queuedBytes: number; readonly dropped: number;
  readonly writeFailures: number; readonly lastError: 'log_projection_failed' | 'log_write_failed' | 'log_close_failed' | 'log_timeout' | null;
}

/** A bounded, best-effort sink. A successful flush means writes completed, not fsync. */
export function createPinoStructuredLogger(options: { destination: Writable; level?: LogLevel; maxRecords?: number;
  maxBytes?: number; timeoutMs?: number; debugCompatibility?: boolean }): { logger: StructuredLogger; status(): PinoLogStatus; flush(): Promise<boolean>; close(): Promise<boolean> } {
  const maxRecords = options.maxRecords ?? 1024, maxBytes = options.maxBytes ?? 1024 * 1024, timeoutMs = options.timeoutMs ?? 5000;
  if (![maxRecords, maxBytes, timeoutMs].every(n => Number.isSafeInteger(n) && n > 0) || !LOG_LEVELS.includes(options.level ?? 'info')) throw new Error('log_options_invalid');
  const destination = options.destination, queue: string[] = [];
  let bytes = 0, inFlight = false, failed = false, closing = false, dropped = 0, writeFailures = 0;
  let lastError: PinoLogStatus['lastError'] = null, closePromise: Promise<boolean> | undefined;
  const listeners = new Set<() => void>();
  function notify() { for (const listener of listeners) listener(); }
  function failure(code: 'log_write_failed' | 'log_close_failed') {
    if (!failed) { failed = true; writeFailures++; lastError = code; dropped += queue.length; queue.length = 0; bytes = 0; }
    notify();
  }
  // Keep the handler attached even after close: late stream errors must remain contained.
  destination.on('error', () => failure(closing ? 'log_close_failed' : 'log_write_failed'));
  function drain() {
    if (failed || inFlight || !queue.length) { notify(); return; }
    const line = queue.shift()!; inFlight = true;
    try {
      destination.write(line, error => {
        if (!inFlight) return;
        inFlight = false; bytes = Math.max(0, bytes - Buffer.byteLength(line));
        if (error) failure('log_write_failed');
        if (!failed) drain(); else notify();
      });
    } catch { inFlight = false; bytes = Math.max(0, bytes - Buffer.byteLength(line)); failure('log_write_failed'); }
  }
  const writer = { write(line: string) {
    const size = Buffer.byteLength(line);
    if (failed || closing || queue.length + Number(inFlight) >= maxRecords || bytes + size > maxBytes) { dropped++; return; }
    bytes += size; queue.push(line); drain();
  } };
  const serializer = pino({ level: 'trace', base: null, timestamp: false, formatters: { level: label => ({ severity: label }) } }, writer);
  const threshold = LOG_LEVELS.indexOf(options.level ?? 'info');
  const logger = createStructuredLogger({ debugCompatibility: options.debugCompatibility, sink: { write(record) {
    if (LOG_LEVELS.indexOf(record.level) >= threshold) serializer[record.level](record);
  } }, onDrop(code) { if (code === 'log_write_failed') writeFailures++; else dropped++; lastError = code; } });
  function waitUntil(predicate: () => boolean): Promise<boolean> {
    return new Promise(resolve => {
      let settled = false;
      const finish = (ok: boolean) => { if (settled) return; settled = true; clearTimeout(timer); listeners.delete(check); resolve(ok); };
      const check = () => { if (failed) finish(false); else if (predicate()) finish(true); };
      const timer = setTimeout(() => { lastError = 'log_timeout'; finish(false); }, timeoutMs);
      listeners.add(check); check();
    });
  }
  async function flush() { return waitUntil(() => !inFlight && !queue.length); }
  function close() {
    if (closePromise) return closePromise;
    closing = true;
    closePromise = (async () => {
      if (!await flush()) { dropped += queue.length; for (const line of queue) bytes -= Buffer.byteLength(line); queue.length = 0; return false; }
      try { destination.end(); } catch { failure('log_close_failed'); return false; }
      if (destination.writableFinished) return !failed;
      const finish = () => notify();
      destination.once('finish', finish);
      try { return await waitUntil(() => destination.writableFinished); }
      finally { destination.off('finish', finish); }
    })();
    return closePromise;
  }
  return { logger, status: () => ({ queued: queue.length + Number(inFlight), queuedBytes: bytes, dropped, writeFailures, lastError }), flush, close };
}
