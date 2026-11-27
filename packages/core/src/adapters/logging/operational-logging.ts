import { Writable } from 'node:stream';
import { createPinoStructuredLogger } from './pino-structured-log.js';
import type { LogLevel } from '../../ports/structured-log.js';

// A destination can emit an error after its write callback or after our close.
// Install only one containment listener per shared stream, including stderr.
const protectedDestinations = new WeakSet<Writable>();

/** Process-owned diagnostics. Closing drains our queue without ending the caller's stream. */
export function createOperationalLogging(options: { destination?: Writable; level?: LogLevel } = {}) {
  const destination = options.destination ?? process.stderr;
  if (!protectedDestinations.has(destination)) {
    destination.on('error', () => { /* diagnostic destination failures are best effort */ });
    protectedDestinations.add(destination);
  }
  const output = new Writable({
    write(chunk: Buffer, _encoding, done) {
      try { destination.write(chunk, done); } catch { done(new Error('log_write_failed')); }
    },
  });
  return createPinoStructuredLogger({ destination: output, level: options.level });
}
