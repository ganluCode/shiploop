import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createOperationalLogging } from '../../../packages/core/src/adapters/logging/operational-logging.ts';

describe('operational logging assembly', () => {
  it('shares projected context, filters levels, and closes idempotently without closing the destination', async () => {
    let output = '', ended = 0;
    const destination = new Writable({ write(chunk, _encoding, done) { output += chunk.toString(); done(); }, final(done) { ended++; done(); } });
    const logging = createOperationalLogging({ destination, level: 'info' });
    const child = logging.logger.child({ stage: 'host', projectId: 'project' });
    child.log('debug', 'host.debug');
    child.log('info', 'host.request', { status: 'ready', facts: { statusCode: 200, authorization: 'Bearer secret' } });
    expect(await logging.close()).toBe(true);
    expect(await logging.close()).toBe(true);
    const lines = output.trim().split('\n').map(line => JSON.parse(line));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ event: 'host.request', stage: 'host', projectId: 'project', status: 'ready', facts: { statusCode: 200 } });
    expect(output).not.toContain('secret');
    expect(ended).toBe(0);
  });
  it('contains destination failures and reports a bounded close', async () => {
    const destination = new Writable({ write(_chunk, _encoding, done) { done(new Error('disk full')); } });
    const logging = createOperationalLogging({ destination });
    logging.logger.log('info', 'core.test');
    expect(await logging.close()).toBe(false);
  });
  it('rejects invalid configured levels before opening resources', () => {
    expect(() => createOperationalLogging({ level: 'verbose' as never })).toThrow('log_options_invalid');
  });
});
