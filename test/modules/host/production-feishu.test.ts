import { createHmac } from 'node:crypto';
import { expect, it } from 'vitest';
import { createFeishuResultsChannel } from '../../../packages/host/src/runtime/production-feishu.js';

it('uses the Batch and closeout stage as the subject of composition failures', async () => {
  const bodies: any[] = [];
  const channel = createFeishuResultsChannel({ locale: 'zh-CN', webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
    fetch: async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return new Response('{"code":0}'); } });
  await channel.send({ deliveryId: 'batch-failed', attempt: 1, signal: new AbortController().signal,
    summary: { kind: 'integration_status', status: 'blocked', notificationScope: 'batch', batchId: 'batch-1',
      phaseId: 'P05', featureCode: 'P05-F02', executionStage: 'batch_finalization', blockReasons: ['verification_failed'] } });
  expect(bodies[0].card.header.title.content).toBe('[shiploop] Batch 组合验收失败');
  expect(JSON.stringify(bodies[0])).toContain('关联 Feature');
  expect(JSON.stringify(bodies[0])).toContain('batch-1');
  expect(JSON.stringify(bodies[0])).toContain('batch_finalization');
});

it('does not turn successful integrations or unknown informational events into execution failures', async () => {
  const bodies: string[] = [];
  const channel = createFeishuResultsChannel({ webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
    fetch: async (_url, init) => { bodies.push(String(init?.body)); return new Response('{"code":0}'); } });
  for (const summary of [{ kind: 'integration_status', status: 'integration_passed' },
    { kind: 'integration_status', status: 'dependency_passed' }, { kind: 'future_information' }]) {
    expect(await channel.send({ deliveryId: 'info', attempt: 1, summary, signal: new AbortController().signal }))
      .toMatchObject({ skipped: true });
  }
  expect(bodies).toEqual([]);
  await channel.send({ deliveryId: 'blocked', attempt: 1, signal: new AbortController().signal,
    summary: { kind: 'integration_status', status: 'blocked', featureCode: 'P01-F06', blockReasons: ['merge_conflict'] } });
  expect(bodies[0]).toContain('merge_conflict');
});

it('notifies abnormal pauses without claiming a Task terminal failure',async()=>{
  const bodies:string[]=[];
  const channel=createFeishuResultsChannel({locale:'zh-CN',webhookUrl:'https://open.feishu.cn/open-apis/bot/v2/hook/test',
    fetch:async(_url,init)=>{bodies.push(String(init?.body));return new Response('{"code":0}');}});
  await channel.send({deliveryId:'paused-1',attempt:1,signal:new AbortController().signal,
    summary:{kind:'run_paused',runId:'run',taskCode:'P01-F02-T007',reason:'infrastructure_error'}});
  expect(bodies[0]).toContain('执行暂停');
  expect(bodies[0]).toContain('infrastructure_error');
});

it('sends actual start cards with readable task identity and independently configurable switches', async () => {
  const bodies: any[] = [];
  const channel = createFeishuResultsChannel({ locale: 'zh-CN',
    webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
    notify: { run_started: false, task_started: true },
    fetch: async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return new Response('{"code":0}'); } });
  const input = { deliveryId: 'start-1', attempt: 1, signal: new AbortController().signal,
    summary: { kind: 'task_started', runStarted: true, featureCode: 'P01-F02', taskCode: 'P01-F02-T004',
      complexity: 'medium', models: ['provider/model'] } };
  await channel.send(input);
  expect(bodies[0].card.header.title.content).toBe('[shiploop] Task 开始执行');
  expect(JSON.stringify(bodies[0])).toContain('P01-F02-T004');
  expect(JSON.stringify(bodies[0])).toContain('provider/model');
  expect(JSON.stringify(bodies[0])).not.toContain('会话耗时');
  const disabled = createFeishuResultsChannel({ webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
    notify: { run_started: false, task_started: false }, fetch: async () => { throw new Error('must not send'); } });
  expect(await disabled.send(input)).toMatchObject({ skipped: true });
});

it('shows stable readable identities and distinguishes planning from accepted coding Tasks', async () => {
  const bodies: any[] = [];
  const channel = createFeishuResultsChannel({ locale: 'zh-CN',
    webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
    fetch: async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return new Response('{"code":0}'); } });
  const input = { deliveryId: 'display-1', attempt: 1, signal: new AbortController().signal,
    summary: { kind: 'task_terminal', status: 'passed', taskKind: 'planning', projectName: 'desktop-platform',
      featureId: 'feature-uuid', featureCode: 'P01-F02', featureTitle: 'Storage',
      taskId: 'task-uuid', taskCode: 'P01-F02-PLAN', taskTitle: 'Generate plan', runId: 'run-uuid',
      models: ['wlb/gpt-6.1-sol'] } };
  await channel.send(input);
  expect(bodies[0].card.header.title.content).toBe('[shiploop] 规划完成，等待批准');
  const identity = bodies[0].card.elements[1].fields;
  expect(identity).toEqual(expect.arrayContaining([
    expect.objectContaining({ text: { tag: 'plain_text', content: 'Feature\nP01-F02 · Storage' } }),
    expect.objectContaining({ text: { tag: 'plain_text', content: 'Task\nP01-F02-PLAN · Generate plan' } }),
  ]));
  expect(JSON.stringify(identity)).not.toContain('uuid');
  expect(JSON.stringify(bodies[0].card.elements.at(-1))).toContain('run-uuid');
  expect(JSON.stringify(bodies[0].card.elements.at(-1))).toContain('task-uuid');
  expect(JSON.stringify(bodies[0])).toContain('wlb/gpt-6.1-sol');
  expect(JSON.stringify(bodies[0])).not.toContain('难度');
  await channel.send({ ...input, summary: { ...input.summary, locale: 'en-US', taskKind: 'planning' } });
  expect(bodies[1].card.header.title.content).toBe('[shiploop] Plan ready for approval');
  await channel.send({ ...input, summary: { ...input.summary, taskKind: 'coding', taskCode: 'P01-F02-T001' } });
  expect(bodies[2].card.header.title.content).toBe('[shiploop] Task 验收通过');
  await channel.send({ ...input, summary: { kind: 'task_terminal', status: 'failed', taskKind: 'planning', taskId: 'old-uuid' } });
  expect(bodies[3].card.header.title.content).toBe('[shiploop] 执行失败停止');
  expect(JSON.stringify(bodies[3])).toContain('old-uuid');
  await channel.send({ ...input, summary: { ...input.summary, kind: 'task_started' } });
  expect(bodies[4].card.header.title.content).toBe('[shiploop] 规划开始执行');
  expect(JSON.stringify(bodies[4])).toContain('wlb/gpt-6.1-sol');
  expect(JSON.stringify(bodies[4])).not.toContain('难度');
});

it('defaults to English, honors frozen summary locale on retries and preserves raw values', async () => {
  const bodies: string[] = [];
  const channel = createFeishuResultsChannel({ webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
    fetch: async (_url, init) => { bodies.push(String(init?.body)); return new Response('{"code":0}'); } });
  const summary = { kind: 'task_terminal', projectName: '中文项目', taskId: 'task-1', status: 'passed',
    reason: '保留故障原文', complexity: 'medium', models: ['provider/model'], durationMs: 60000,
    durationPartial: true, tokenUsage: { inputTokens: 2000, outputTokens: 1000, partial: true } };
  const input = { deliveryId: 'locale-1', attempt: 1, signal: new AbortController().signal, summary };
  await channel.send(input);
  expect(bodies[0]).toContain('Task accepted');
  expect(bodies[0]).toContain('recorded portion');
  expect(bodies[0]).toContain('中文项目');
  expect(bodies[0]).toContain('保留故障原文');
  expect(bodies[0]).toContain('provider/model');
  expect(bodies[0]).toContain('3.0k');
  await channel.send({ ...input, summary: { ...summary, locale: 'zh-CN' } });
  await channel.send({ ...input, attempt: 2, summary: { ...summary, locale: 'zh-CN' } });
  expect(bodies[1]).toContain('Task 验收通过');
  expect(bodies[1]).toBe(bodies[2]);
});

it('sends a signed card with a bounded safe summary and supports event switches', async () => {
  const bodies: Record<string, unknown>[] = [];
  const channel = createFeishuResultsChannel({ webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
    locale: 'zh-CN', secret: 'test-secret', now: () => 1700000000000,
    notify: { task_completed: true, feature_completed: false },
    fetch: async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return new Response('{"code":0}'); } });
  const signal = new AbortController().signal;
  const receipt = await channel.send({ deliveryId: 'delivery-1', attempt: 1, signal,
    summary: { kind: 'task_terminal', taskId: 'task-1', status: 'passed', complexity: 'medium',
      durationMs: 120000, tokenUsage: { inputTokens: 1000, outputTokens: 250 } } });
  expect(bodies[0]).toMatchObject({ msg_type: 'interactive', card: {
    config: { wide_screen_mode: true }, header: { template: 'green' }, elements: expect.arrayContaining([
      expect.objectContaining({ tag: 'div', text: { tag: 'lark_md', content: '**项目与任务**' } }),
      expect.objectContaining({ tag: 'div', fields: expect.arrayContaining([
        expect.objectContaining({ text: { tag: 'plain_text', content: '难度\nmedium' } }),
        expect.objectContaining({ text: { tag: 'plain_text', content: 'Token（含缓存）\n1.3k（已记录部分）' } }),
      ]),
      }),
    ]) }, timestamp: '1700000000',
    sign: createHmac('sha256', '1700000000\ntest-secret').update('').digest('base64') });
  expect(JSON.stringify(receipt)).not.toContain('test-secret');
  await channel.send({ deliveryId: 'delivery-2', attempt: 1, signal, summary: { kind: 'feature_finalized', outcome: 'passed' } });
  expect(bodies).toHaveLength(1);
  await channel.send({ deliveryId: 'delivery-3', attempt: 1, signal,
    summary: { kind: 'model_fallback', resultCategory: 'quota_blocked', provider: 'backup', model: 'model' } });
  expect(JSON.stringify(bodies[1])).toContain('切换备用模型');
});

it.each([
  { usage: { inputTokens: 5266687, outputTokens: 71844, cacheReadTokens: 5096704 }, total: '5.3M', rate: '96.8%' },
  { usage: { inputTokens: 999999, outputTokens: 1, cacheReadTokens: 0 }, total: '1.0M', rate: '0.0%' },
  { usage: { inputTokens: 8000, outputTokens: 300, cacheReadTokens: 6000 }, total: '8.3k', rate: '75.0%' },
  { usage: { inputTokens: 8000, outputTokens: 300, cacheReadTokens: 6000, partial: true }, total: '8.3k（已记录部分）', rate: '75.0%（已记录部分）' },
  { usage: { inputTokens: 1000, outputTokens: 300, cacheReadTokens: 0 }, total: '1.3k', rate: '0.0%' },
  { usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }, total: '0.0k', rate: '未知' },
  { usage: { inputTokens: 1000, outputTokens: 300 }, total: '1.3k（已记录部分）', rate: '未知' },
])('renders cache-inclusive usage and weighted hit rate: $rate', async ({ usage, total, rate }) => {
  const bodies: string[] = [];
  const channel = createFeishuResultsChannel({ locale: 'zh-CN', webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
    fetch: async (_url, init) => { bodies.push(String(init?.body)); return new Response('{"code":0}'); } });
  await channel.send({ deliveryId: 'usage', attempt: 1, signal: new AbortController().signal,
    summary: { kind: 'task_terminal', status: 'passed', tokenUsage: usage } });
  expect(bodies[0]).toContain(JSON.stringify(`Token（含缓存）\n${total}`));
  expect(bodies[0]).toContain(JSON.stringify(`缓存命中率\n${rate}`));
});

it('confirms cancellation only after the in-flight sender has actually stopped', async () => {
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const channel = createFeishuResultsChannel({ webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
    fetch: async (_url, init) => {
      started();
      return new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    } });
  const input = { deliveryId: 'cancel-1', attempt: 1, signal: new AbortController().signal,
    summary: { kind: 'run_ended', status: 'failed' } };
  const sending = channel.send(input);
  const rejected = expect(sending).rejects.toThrow('feishu_rejected');
  await ready;
  expect(await channel.cancel!(input)).toBe(true);
  await rejected;
});

it('rejects redirects and non-success application responses without exposing the webhook', async () => {
  const channel = createFeishuResultsChannel({ webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
    fetch: async () => new Response('{"code":19021,"msg":"secret response"}') });
  await expect(channel.send({ deliveryId: 'delivery-1', attempt: 1, signal: new AbortController().signal,
    summary: { kind: 'run_ended', status: 'failed' } })).rejects.toThrow('feishu_rejected');
});
