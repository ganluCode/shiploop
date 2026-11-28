import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { runHostStartEntry } from '../../../packages/host/src/runtime/start-entry.ts';
import { connectToHost } from '../../../packages/host/src/index.ts';
import { debugEvent } from '../../../packages/core/src/application/execution-debug.ts';
import { parseDebugArgs, runDebugCli } from '../../../packages/cli/src/debug.ts';

it('rejects invalid CLI selectors and flags before I/O', () => {
  for (const args of [['debug','on','--follow'],['debug','logs','--run','../x'],['debug','logs','--batch','a','--run','b'],
    ['debug','status','--project','a'],['debug','logs','--limit','0'],['debug','off','--json','--json']]) {
    expect(() => parseDebugArgs(args)).toThrow();
  }
});

it('hot toggles and reads through authenticated HostClient and CLI without starting execution', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'debug-host-')));
  let host: Awaited<ReturnType<typeof runHostStartEntry>>['host'];
  const stdout: string[] = [], stderr: string[] = [], io = { stdout: (s: string) => stdout.push(s), stderr: (s: string) => stderr.push(s) };
  try {
    host = (await runHostStartEntry(['node','start.js','--data-root',root], io)).host;
    expect(host, `Host start failed: ${stderr.join(' ')}`).toBeDefined();
    const client = await connectToHost({ canonicalRoot: root });
    try {
      expect((await client.debugStatus()).enabled).toBe(false);
      expect((await client.debugStatus()).notifications).toMatchObject({
        health: expect.stringMatching(/^(idle|healthy|degraded)$/), consecutiveFailures: 0,
        lastFailureStage: null, blockedSequence: null, moreEventsAvailable: false,
      });
      expect((await fetch(`http://127.0.0.1:${host!.port}/v1/host/debug`)).status).toBe(401);
      expect((await runDebugCli({ args: ['debug','on','--data-root',root,'--json'], io })).exitCode).toBe(0);
      expect((await client.debugStatus()).enabled).toBe(true);
      host!.core.executionDebug.run({ batchId: 'batch-test', runId: 'run-test' }, () => debugEvent('gate.test', { reason: 'ready' }));
      const page = await client.debugLogs({ batchId: 'batch-test', runId: 'run-test' });
      expect(page.records).toHaveLength(1);
      expect(page.records[0]).toMatchObject({ event: 'gate.test', hostInstanceId: host!.hostInstanceId });
      await expect(client.debugLogs({ batchId: '../escape' })).rejects.toMatchObject({ code: 'invalid_input' });
      expect((await runDebugCli({ args: ['debug','logs','--batch','batch-test','--data-root',root,'--json'], io })).exitCode).toBe(0);
      expect(stdout.join('')).toContain('gate.test');
      const controller = new AbortController(); controller.abort();
      expect((await runDebugCli({ args: ['debug','logs','--batch','batch-test','--follow','--data-root',root], io, signal: controller.signal })).exitCode).toBe(4);
      expect((await client.configureDebug({ enabled: false })).enabled).toBe(false);
      expect((await client.status()).hostInstanceId).toBe(host!.hostInstanceId);
    } finally { client.close(); }
  } finally { await host?.close(); rmSync(root, { recursive: true, force: true }); }
}, 30000);
