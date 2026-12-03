import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, expect, it } from 'vitest';
import { startHost, connectToHost } from '../../../packages/host/src/index.ts';
import { createCommandsTestFixture } from '../../helpers/p02-2/index.ts';
import { runFeishuCli, parseFeishuArgs } from '../../../packages/cli/src/feishu.js';
import { Readable } from 'node:stream';

beforeAll(() => { execFileSync(process.execPath, ['scripts/build-host-lock.ts'], { timeout: 60000 }); });

it('edits private bots over authenticated HTTP/HostClient and CLI without leaking credentials', async () => {
  const fixture = createCommandsTestFixture({ prefix: 'shiploop-bots-api-' });
  const host = await startHost({ dataRoot: fixture.dataRoot, capabilityCatalog: fixture.capabilityCatalog, env: {} });
  let client: Awaited<ReturnType<typeof connectToHost>> | undefined;
  const secret = 'test-signing-do-not-return', key = 'test-hook-do-not-return';
  try {
    client = await connectToHost({ canonicalRoot: fixture.dataRoot });
    expect(await client.listFeishuBots()).toEqual({ bots: [] });
    const saved = await client.setFeishuBot({ id: 'ops', name: 'Operations', key, secret, expectedRevision: 0 });
    expect(saved).toMatchObject({ revision: 1, hasSecret: true });
    expect(JSON.stringify(saved)).not.toContain(key);
    expect(JSON.stringify(saved)).not.toContain(secret);
    await expect(client.setFeishuBot({ id: 'ops', name: 'stale', expectedRevision: 0 })).rejects.toMatchObject({ code: 'conflict' });
    const token = readFileSync(join(fixture.dataRoot, 'host/auth.token'), 'utf8').trim();
    const base = `http://127.0.0.1:${host.port}/v1/host/feishu/bots`;
    const rejectedHeaders: Record<string, string>[] = [{}, { Authorization: `Bearer ${token}`, Origin: 'https://example.com' }];
    for (const headers of rejectedHeaders) {
      expect((await fetch(base, { headers })).status).toBe(401);
    }
    const response = await fetch(base + '/set', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'bad', expectedRevision: 0, webhookUrl: `https://example.com/${secret}` }) });
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain(secret);
    let output = '';
    const result = await runFeishuCli({ args: ['feishu', 'set', '--input', '-', '--data-root', fixture.dataRoot, '--json'],
      input: Readable.from([JSON.stringify({ id: 'dev', key, expectedRevision: 0 })]),
      io: { stdout: text => { output += text; }, stderr: text => { output += text; } } });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(output)).toMatchObject({ ok: true, result: { id: 'dev' } });
    expect(output).not.toContain(key);
    expect((await client.listFeishuBots()).bots).toHaveLength(2);
    const dev = (await client.listFeishuBots()).bots.find(bot => bot.id === 'dev')!;
    await client.removeFeishuBot({ id: 'dev', expectedRevision: dev.revision });
    expect((await client.listFeishuBots()).bots.map(bot => bot.id)).toEqual(['ops']);
  } finally { client?.close(); await host.close(); fixture.cleanup(); }
}, 30000);

it('does not accept bot credentials as command-line flags or silently conflicting arguments', () => {
  for (const args of [ ['feishu', 'set', '--key', 'secret'], ['feishu', 'list', '--input', 'x'],
    ['feishu', 'remove', '--id', 'ops', '--revision', '0'], ['feishu', 'set', '--input', '-', '--input', 'x'] ]) {
    expect(() => parseFeishuArgs(args)).toThrow('feishu_input_invalid');
  }
});
