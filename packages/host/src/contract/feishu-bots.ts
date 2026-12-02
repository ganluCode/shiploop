export interface FeishuBotStatus {
  readonly id: string;
  readonly name: string;
  readonly revision: number;
  readonly enabled: boolean;
  readonly hasWebhook: boolean;
  readonly hasSecret: boolean;
}
export interface FeishuBotList { readonly bots: readonly FeishuBotStatus[] }
export interface SetFeishuBotInput {
  readonly id: string;
  readonly expectedRevision: number;
  readonly name?: string;
  readonly enabled?: boolean;
  readonly key?: string;
  readonly webhookUrl?: string;
  /** Omitted: retain existing secret; null: remove signing secret. */
  readonly secret?: string | null;
}
export interface RemoveFeishuBotInput { readonly id: string; readonly expectedRevision: number }

export function validateFeishuBotList(value: unknown): FeishuBotList {
  const raw = value as FeishuBotList;
  const keys = ['id', 'name', 'revision', 'enabled', 'hasWebhook', 'hasSecret'];
  if (!raw || Object.keys(raw).some(key => key !== 'bots') || !Array.isArray(raw.bots) || raw.bots.length > 32
    || raw.bots.some(bot => !bot || Object.keys(bot).some(key => !keys.includes(key))
      || typeof bot.id !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(bot.id)
      || typeof bot.name !== 'string' || bot.name.length > 128 || /[\x00-\x1f\x7f]/.test(bot.name)
      || !Number.isSafeInteger(bot.revision) || bot.revision < 1
      || typeof bot.enabled !== 'boolean' || typeof bot.hasWebhook !== 'boolean' || typeof bot.hasSecret !== 'boolean')
    || new Set(raw.bots.map(bot => bot.id)).size !== raw.bots.length) throw new Error('feishu_response_invalid');
  return raw;
}
