import { afterEach, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createFeishuBotRegistry } from '../../../packages/host/src/runtime/feishu-bots.js';
import { productionFeishuChannels } from '../../../packages/host/src/runtime/production-feishu.js';
import { createProductionCredentialStore } from '../../../packages/host/src/runtime/production-pi-auth.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const registry = () => { const root = realpathSync(mkdtempSync(join(resolve(tmpdir()), 'shiploop-bots-'))); roots.push(root); return { root, bots: createFeishuBotRegistry(root) }; };
const url = 'https://open.feishu.cn/open-apis/bot/v2/hook/private-test-key';

it('creates multiple bots, redacts credentials, preserves an omitted secret and fences stale edits', async () => {
  const { bots, root } = registry();
  await bots.set({ id: 'ops', name: 'Operations', webhookUrl: url, secret: 'private-test-secret', expectedRevision: 0 });
  const dev = await bots.set({ id: 'dev', name: 'Developers', key: 'another-private-key', expectedRevision: 0 });
  expect(bots.list().bots).toHaveLength(2);
  expect(JSON.stringify(bots.list())).not.toMatch(/private-test-key|private-test-secret|another-private-key/);
  const updated = await bots.set({ id: 'ops', name: 'Renamed', expectedRevision: 1 });
  expect(updated).toMatchObject({ id: 'ops', hasSecret: true });
  await expect(bots.set({ id: 'ops', name: 'stale', expectedRevision: 1 })).rejects.toThrow('feishu_revision_conflict');
  expect(bots.resolve('ops')?.secret).toBe('private-test-secret');
  expect(statSync(join(root, 'pi/auth.json')).mode & 0o777).toBe(0o600);
  await bots.set({ id: 'ops', secret: null, enabled: false, expectedRevision: updated.revision });
  expect(bots.resolve('ops')).toMatchObject({ enabled: false });
  expect(bots.resolve('ops')?.secret).toBeUndefined();
  await bots.remove({ id: 'dev', expectedRevision: dev.revision });
  expect(bots.list().bots.map(bot => bot.id)).toEqual(['ops']);
  expect(readFileSync(join(root, 'pi/auth.json'), 'utf8')).not.toContain('another-private-key');
});

it('rejects unknown fields, non-Feishu URLs, ambiguous key/url input and secret-bearing invalid input', async () => {
  const { bots } = registry();
  for (const input of [
    { id: '../escape', expectedRevision: 0, key: 'x' },
    { id: 'ops', expectedRevision: 0, webhookUrl: 'https://example.com/private-test-secret' },
    { id: 'ops', expectedRevision: 0, webhookUrl: url, key: 'x' },
    { id: 'ops', expectedRevision: 0, key: 'x', extra: 'private-test-secret' },
  ]) await expect(bots.set(input)).rejects.toThrow('feishu_input_invalid');
  expect(bots.list()).toEqual({ bots: [] });
});

it('reads legacy default bot and preserves unrelated provider credentials during concurrent edits', async () => {
  const { bots, root } = registry();
  mkdirSync(join(root, 'pi'), { mode: 0o700 });
  writeFileSync(join(root, 'pi/auth.json'), JSON.stringify({ feishu: { type: 'webhook', url, secret: 'legacy-sign' },
    example: { type: 'api_key', key: 'provider-original' } }), { mode: 0o600 });
  expect(bots.list().bots).toMatchObject([{ id: 'default', revision: 1, hasSecret: true }]);
  const credentials = createProductionCredentialStore(root);
  await Promise.all([
    bots.set({ id: 'ops', key: 'ops-key', expectedRevision: 0 }),
    credentials.modify('example', async () => ({ type: 'api_key', key: 'provider-rotated' })),
  ]);
  expect(bots.list().bots.map(bot => bot.id)).toEqual(['default', 'ops']);
  expect(bots.resolve('default')?.secret).toBe('legacy-sign');
  expect(await credentials.read('example')).toEqual({ type: 'api_key', key: 'provider-rotated' });
  const revision = bots.resolve('ops')!.revision;
  const results = await Promise.allSettled([
    bots.set({ id: 'ops', name: 'one', expectedRevision: revision }),
    bots.set({ id: 'ops', name: 'two', expectedRevision: revision }),
  ]);
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  const current = bots.resolve('ops')!.revision;
  await bots.remove({ id: 'ops', expectedRevision: current });
  const recreated = await bots.set({ id: 'ops', key: 'replacement', expectedRevision: 0 });
  expect(recreated.revision).toBeGreaterThan(current);
  await expect(bots.remove({ id: 'ops', expectedRevision: current })).rejects.toThrow('feishu_revision_conflict');
});

it('sends to selected bots, persists partial success and freezes recipients across retry and restart', async () => {
  const { bots, root } = registry();
  for (const id of ['alpha', 'beta']) await bots.set({ id, key: id, expectedRevision: 0 });
  const calls: string[] = [];
  let failBeta = true, selected = ['alpha', 'beta'];
  const transport: typeof fetch = async url => {
    calls.push(String(url).split('/').at(-1)!);
    return new Response(JSON.stringify({ code: String(url).endsWith('beta') && failBeta ? 1 : 0 }));
  };
  let checkpoint: Readonly<Record<string, unknown>> | null = null;
  const settings = (() => (() => ({ policies: { feishu: { value: { enabled: true, botIds: selected } } } }))) as any;
  const channel = () => productionFeishuChannels(root, { schemaVersion: 1, providers: [] }, settings, transport)[0]!;
  const input = () => ({ deliveryId: 'multi', attempt: 1, checkpoint,
    saveCheckpoint: (value: Readonly<Record<string, unknown>>) => { checkpoint = structuredClone(value); },
    signal: new AbortController().signal, summary: { kind: 'task_started', taskId: 't' }, projectId: 'p' });
  await expect(channel().send(input())).rejects.toThrow('feishu_delivery_failed');
  expect(checkpoint).toMatchObject({ botIds: ['alpha', 'beta'], deliveredBotIds: ['alpha'] });
  failBeta = false; selected = ['alpha'];
  await channel().send(input());
  expect(calls).toEqual(['alpha', 'beta', 'beta']);
});
