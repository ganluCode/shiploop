import { describe, expect, it } from 'vitest';
import { createFeishuResultsChannel } from '../../../../packages/host/src/runtime/production-feishu.ts';

const webhookUrl = 'https://open.feishu.cn/open-apis/bot/v2/hook/synthetic';
const signal = new AbortController().signal;
const identity = { featureCode: 'P01-F02', featureTitle: 'Storage', taskCode: 'P01-F02-T001', taskTitle: 'Contract', runtime: 'codex', models: ['provider/model'] };

describe('P09 F-012 飞书通知局部映射', () => {
  it.each([
    { kind: 'task_started', status: 'running', title: 'Task 开始执行' },
    { kind: 'task_terminal', status: 'passed', title: 'Task 验收通过' },
    { kind: 'task_terminal', status: 'failed', title: '执行失败停止' },
    { kind: 'run_paused', status: 'paused', title: '执行暂停' },
  ])('渲染 $kind / $status 的业务含义和身份', async ({ kind, status, title }) => {
    const bodies: string[] = [];
    const channel = createFeishuResultsChannel({ webhookUrl, locale: 'zh-CN', fetch: async (_url, init) => {
      bodies.push(String(init?.body)); return new Response('{"code":0}');
    } });
    const receipt = await channel.send({ deliveryId: 'delivery-1', attempt: 1, signal,
      summary: { ...identity, kind, status, reason: 'synthetic reason' } });
    expect(receipt).toMatchObject({ deliveryId: 'delivery-1', attempt: 1 });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain(title);
    expect(bodies[0]).toContain('P01-F02');
    expect(bodies[0]).toContain('P01-F02-T001');
    expect(bodies[0]).toContain('synthetic reason');
    expect(bodies[0]).toContain('codex');
    expect(bodies[0]).toContain('provider/model');
    if (kind === 'run_paused') expect(bodies[0]).not.toContain('Task 验收通过');
  });

  it('跳过成功的 Runtime 结束和关闭的事件', async () => {
    const channel = createFeishuResultsChannel({ webhookUrl, notify: { task_completed: false },
      fetch: async () => { throw new Error('unexpected transport'); } });
    expect(await channel.send({ deliveryId: 'runtime', attempt: 1, signal, summary: { kind: 'run_ended', status: 'succeeded' } })).toMatchObject({ skipped: true });
    expect(await channel.send({ deliveryId: 'disabled', attempt: 1, signal, summary: { kind: 'task_terminal', status: 'passed' } })).toMatchObject({ skipped: true });
  });

  it('重试沿用摘要语言且不输出凭据和无关正文', async () => {
    const bodies: string[] = [];
    const channel = createFeishuResultsChannel({ webhookUrl, secret: 'synthetic-secret', locale: 'en-US', now: () => 1700000000000,
      fetch: async (_url, init) => { bodies.push(String(init?.body)); return new Response('{"code":0}'); } });
    const summary = { ...identity, kind: 'task_terminal', status: 'passed', locale: 'zh-CN', prompt: 'synthetic-full-prompt', code: 'synthetic-code-body' };
    await channel.send({ deliveryId: 'retry', attempt: 1, signal, summary });
    await channel.send({ deliveryId: 'retry', attempt: 2, signal, summary });
    expect(bodies[0]).toBe(bodies[1]);
    expect(bodies[0]).toContain('Task 验收通过');
    for (const secret of ['synthetic-secret', webhookUrl, summary.prompt, summary.code]) expect(bodies[0]).not.toContain(secret);
  });
});
