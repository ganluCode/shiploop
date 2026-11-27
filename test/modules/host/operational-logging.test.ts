import { once } from 'node:events';
import { expect, it } from 'vitest';
import { createHostLifecycleServer } from '../../../packages/host/src/runtime/http-transport.ts';
import type { StructuredLogger } from '../../../packages/core/src/ports/structured-log.ts';

it('records only response metadata without exposing authentication or request bodies', async () => {
  const records: unknown[] = [];
  const logger: StructuredLogger = { child() { return this; }, log(level, event, fields) { records.push({ level, event, fields }); } };
  const server = createHostLifecycleServer({ logger, hostInstanceId: 'host', dataRootIdentity: 'root', startedAt: '2026-01-01T00:00:00Z',
    pid: 1, authToken: 'secret-token', getLifecycleState: () => 'ready', getActivities: () => ({ accepted: 0, quiescing: 0 }), stop: {} as never });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const port = (server.address() as {port: number}).port;
    const response = await fetch(`http://127.0.0.1:${port}/v1/host/status`, { headers: { authorization: 'Bearer secret-token-extra' } });
    expect(response.status).toBe(401);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ event: 'host.request', fields: { facts: { statusCode: 401 }, status: 'completed' } });
    expect(JSON.stringify(records)).not.toContain('secret-token');
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});
