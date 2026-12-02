import { readPrivatePiJson } from './production-pi-config.js';
import { modifyProductionAuth } from './production-pi-auth.js';
import type { FeishuBotStatus, FeishuBotList } from '../contract/feishu-bots.js';

interface Bot { name: string; revision: number; enabled: boolean; url: string; secret?: string }
function invalid(): never { throw new Error('feishu_input_invalid'); }
function record(value: unknown, keys?: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || keys && Object.keys(value).some(key => !keys.includes(key))) invalid();
  return value as Record<string, unknown>;
}
function id(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(value)) invalid();
  return value;
}
function webhook(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048) invalid();
  let url: URL;
  try { url = new URL(value); } catch { return invalid(); }
  if (url.protocol !== 'https:' || !['open.feishu.cn', 'open.larksuite.com'].includes(url.hostname)
    || url.port || !/^\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]+$/.test(url.pathname)
    || url.username || url.password || url.search || url.hash) invalid();
  return url.href;
}
function secret(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) invalid();
  return value;
}
function readBots(value: unknown): Record<string, Bot> {
  if (value === undefined) return Object.create(null);
  const raw = record(value, ['type', 'url', 'secret', 'bots', 'generation']);
  if (raw.type !== 'webhook') invalid();
  if (raw.bots === undefined) return { default: { name: 'Default', revision: 1, enabled: true,
    url: webhook(raw.url), ...(raw.secret === undefined ? {} : { secret: secret(raw.secret) }) } };
  if (raw.url !== undefined || raw.secret !== undefined) invalid();
  const values = record(raw.bots);
  if (Object.keys(values).length > 32) invalid();
  const bots: Record<string, Bot> = Object.create(null);
  for (const [key, value] of Object.entries(values)) {
    id(key);
    const bot = record(value, ['name', 'revision', 'enabled', 'url', 'secret']);
    if (typeof bot.name !== 'string' || !bot.name.trim() || bot.name.length > 128 || /[\x00-\x1f\x7f]/.test(bot.name)
      || !Number.isSafeInteger(bot.revision) || Number(bot.revision) < 1 || typeof bot.enabled !== 'boolean') invalid();
    bots[key] = { name: bot.name, revision: Number(bot.revision), enabled: bot.enabled, url: webhook(bot.url),
      ...(bot.secret === undefined ? {} : { secret: secret(bot.secret) }) };
  }
  return bots;
}
function status(key: string, bot: Bot): FeishuBotStatus {
  return { id: key, name: bot.name, revision: bot.revision, enabled: bot.enabled, hasWebhook: true, hasSecret: !!bot.secret };
}
function generation(value: unknown, bots: Record<string, Bot>): number {
  const previous = value === undefined ? undefined : record(value).generation;
  const highest = Math.max(0, ...Object.values(bots).map(bot => bot.revision));
  if (previous !== undefined && (!Number.isSafeInteger(previous) || Number(previous) < highest || Number(previous) >= Number.MAX_SAFE_INTEGER)) invalid();
  return Number(previous ?? highest);
}
export function createFeishuBotRegistry(root: string) {
  const read = () => {
    const data = readPrivatePiJson(root, 'auth.json');
    return readBots(data === undefined ? undefined : record(data).feishu);
  };
  return {
    list(): FeishuBotList { return { bots: Object.entries(read()).sort(([a], [b]) => a.localeCompare(b)).map(([key, bot]) => status(key, bot)) }; },
    resolve(key: string): Bot | undefined { return read()[id(key)]; },
    async set(input: unknown): Promise<FeishuBotStatus> {
      const raw = record(input, ['id', 'expectedRevision', 'name', 'enabled', 'key', 'webhookUrl', 'secret']);
      const key = id(raw.id);
      if (!Number.isSafeInteger(raw.expectedRevision) || Number(raw.expectedRevision) < 0
        || raw.key !== undefined && raw.webhookUrl !== undefined) invalid();
      let saved: Bot | undefined;
      await modifyProductionAuth(root, data => {
        const bots = readBots(data.feishu), old = bots[key];
        const nextGeneration = generation(data.feishu, bots) + 1;
        if ((old?.revision ?? 0) !== raw.expectedRevision) throw new Error('feishu_revision_conflict');
        if (!old && Object.keys(bots).length >= 32) invalid();
        const name = raw.name ?? old?.name ?? key, enabled = raw.enabled ?? old?.enabled ?? true;
        if (typeof name !== 'string' || !name.trim() || name.length > 128 || /[\x00-\x1f\x7f]/.test(name)
          || typeof enabled !== 'boolean') invalid();
        if (raw.key !== undefined && (typeof raw.key !== 'string' || !/^[A-Za-z0-9_-]+$/.test(raw.key))) invalid();
        const url = webhook(raw.key === undefined ? raw.webhookUrl ?? old?.url
          : `https://open.feishu.cn/open-apis/bot/v2/hook/${raw.key}`);
        const signing = raw.secret === undefined ? old?.secret : secret(raw.secret);
        const next = { name, enabled, url, revision: nextGeneration, ...(signing ? { secret: signing } : {}) };
        saved = next; bots[key] = next;
        data.feishu = { type: 'webhook', bots, generation: nextGeneration };
      });
      return status(key, saved!);
    },
    async remove(input: unknown): Promise<FeishuBotList> {
      const raw = record(input, ['id', 'expectedRevision']), key = id(raw.id);
      if (!Number.isSafeInteger(raw.expectedRevision) || Number(raw.expectedRevision) < 1) invalid();
      await modifyProductionAuth(root, data => {
        const bots = readBots(data.feishu);
        if (bots[key]?.revision !== raw.expectedRevision) throw new Error('feishu_revision_conflict');
        const nextGeneration = generation(data.feishu, bots) + 1;
        delete bots[key]; data.feishu = { type: 'webhook', bots, generation: nextGeneration };
      });
      return this.list();
    },
  };
}
export type FeishuBotRegistry = ReturnType<typeof createFeishuBotRegistry>;
