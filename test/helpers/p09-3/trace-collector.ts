import { createServer } from 'node:http';

/** Actual bounded loopback OTLP receiver. Captures payload bytes, never auth headers.
 * Only the owner closes its listener/connections after the test Host has exited.
 */
export async function openTraceCollector() {
  const requests: string[] = [];
  let bytes = 0, failed = false, closed = false;
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/traces') { failed = true; res.writeHead(404).end(); req.resume(); return; }
    const chunks: Buffer[] = []; let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size + bytes > 2 * 1024 * 1024 || requests.length >= 256) { failed = true; req.destroy(); }
      else chunks.push(chunk);
    });
    req.on('error', () => { failed = true; });
    req.on('end', () => {
      bytes += size;
      if (failed) { res.writeHead(413).end(); return; }
      requests.push(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  server.requestTimeout = 2000;
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/v1/traces`,
    drain() { const capture = { transport: 'actual-loopback-otlp-http' as const, failed, requests: requests.splice(0) }; bytes = 0; return capture; },
    async close() {
      if (!closed) { await new Promise<void>((resolve, reject) => { server.close(e => e ? reject(e) : resolve()); server.closeAllConnections(); }); closed = true; }
      return { collectorClosed: closed, connectionsClosed: true };
    },
  };
}
