import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createPinoStructuredLogger } from '../../../packages/core/src/adapters/logging/pino-structured-log.js';

class MemoryDestination extends Writable {
  lines: string[] = [];
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) { this.lines.push(chunk.toString()); done(); }
}

describe('Pino structured log adapter', () => {
  it('filters levels and preserves safe context precedence and JSON envelope', async () => {
    const destination = new MemoryDestination();
    const adapter = createPinoStructuredLogger({ destination, level: 'info' });
    const child = adapter.logger.child({ taskId: 'parent' }).child({ taskId: 'child' });
    child.log('debug', 'runtime.debug');
    child.log('info', 'runtime.done', { taskId: 'event', facts: { count: 2, prompt: 'SECRET' }, ...({ level: 'fatal', event: 'bad' } as object) });
    expect(await adapter.close()).toBe(true);
    expect(destination.lines).toHaveLength(1);
    const record = JSON.parse(destination.lines[0]!);
    expect(record).toMatchObject({ schemaVersion: 1, level: 'info', event: 'runtime.done', taskId: 'event', facts: { count: 2 } });
    expect(destination.lines[0]).not.toContain('SECRET');
  });

  it('bounds backpressure and reports timeout and discarded queued records', async () => {
    const destination = new Writable({ write(_chunk, _encoding, _done) { /* deliberately stalled */ } });
    const adapter = createPinoStructuredLogger({ destination, maxRecords: 2, maxBytes: 4096, timeoutMs: 15 });
    for (let i = 0; i < 20; i++) adapter.logger.log('info', 'runtime.progress');
    expect(adapter.status()).toMatchObject({ queued: 2, dropped: 18 });
    const closing = adapter.close();
    expect(adapter.close()).toBe(closing);
    expect(await closing).toBe(false);
    expect(adapter.status()).toMatchObject({ queued: 1, dropped: 19, lastError: 'log_timeout' });
  });

  it('contains asynchronous stream and close failures without exposing error text', async () => {
    const destination = new Writable({ write(_chunk, _encoding, done) { done(new Error('PRIVATE_WRITE')); } });
    const adapter = createPinoStructuredLogger({ destination, timeoutMs: 100 });
    expect(() => adapter.logger.log('error', 'runtime.error', { error: new Error('PRIVATE_BUSINESS') })).not.toThrow();
    expect(await adapter.close()).toBe(false);
    expect(adapter.status().writeFailures).toBe(1);
    expect(JSON.stringify(adapter.status())).not.toContain('PRIVATE');
    const closeFail = new Writable({ write(_chunk, _encoding, done) { done(); }, final(done) { done(new Error('PRIVATE_CLOSE')); } });
    const second = createPinoStructuredLogger({ destination: closeFail, timeoutMs: 100 });
    expect(await second.close()).toBe(false);
    expect(second.status()).toMatchObject({ writeFailures: 1, lastError: 'log_close_failed' });
  });

  it('contains synchronous write errors and bounds records by bytes', async () => {
    const destination = new MemoryDestination();
    destination.write = (() => { throw new Error('PRIVATE_SYNC'); }) as typeof destination.write;
    const adapter = createPinoStructuredLogger({ destination });
    expect(() => adapter.logger.log('info', 'runtime.write')).not.toThrow();
    expect(await adapter.flush()).toBe(false);
    expect(adapter.status()).toMatchObject({ writeFailures: 1, lastError: 'log_write_failed' });
    const limited = createPinoStructuredLogger({ destination: new MemoryDestination(), maxBytes: 1 });
    limited.logger.log('info', 'runtime.write');
    expect(limited.status()).toMatchObject({ queued: 0, dropped: 1 });
    expect(await limited.close()).toBe(true);
  });

  it('drops unsafe projections and keeps the original business exception', async () => {
    const destination = new MemoryDestination();
    const adapter = createPinoStructuredLogger({ destination });
    const business = new Error('business');
    const fields = Object.defineProperty({}, 'facts', { get() { throw new Error('PRIVATE_GETTER'); } });
    try { try { throw business; } catch (error) { adapter.logger.log('error', 'runtime.error', fields); throw error; } }
    catch (error) { expect(error).toBe(business); }
    expect(await adapter.close()).toBe(true);
    expect(destination.lines).toHaveLength(0);
    expect(adapter.status()).toMatchObject({ dropped: 1, lastError: 'log_projection_failed' });
  });
});
