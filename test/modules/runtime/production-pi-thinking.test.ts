import { expect, it } from 'vitest';
import type { Model, SimpleStreamOptions } from '@earendil-works/pi-ai';
import { normalizeContext } from '@earendil-works/pi-ai';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-responses';
import { productionThinkingOptions } from '../../../packages/host/src/runtime/production-pi-thinking.js';
import { repairRequestMaxTokens } from '../../../packages/host/src/runtime/production-pi-runner.js';

it('caps repair output by the remaining grant, accounting for input and past requests', () => {
  expect(repairRequestMaxTokens(128000, 40000, 2000, 1000)).toBe(37000);
  expect(repairRequestMaxTokens(4096, 40000, 2000, 1000)).toBe(4096);
  expect(repairRequestMaxTokens(128000, 3000, 2000, 1000)).toBe(0);
});

const model: Model<'openai-responses'> = { id: 'test-model', name: 'Test', provider: 'offline',
  api: 'openai-responses', baseUrl: 'http://127.0.0.1:1/v1', reasoning: true, input: ['text'],
  contextWindow: 32000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };

it.each([undefined, 'off', 'low', 'high'] as const)('Responses HTTP payload honors optional thinking policy: %s', async configured => {
  const payloads: Record<string, unknown>[] = [];
  const options: SimpleStreamOptions = { apiKey: 'offline-key', maxTokens: 32, maxRetries: 0,
    // AgentSession maps its internal off state to omitted SDK reasoning options.
    reasoning: configured === 'off' ? undefined : configured,
    fetch: async (_url, init) => {
      payloads.push(JSON.parse(String(init?.body)));
      return new Response('{"error":{"message":"offline transport stopped"}}', {
        status: 400, headers: { 'content-type': 'application/json' } });
    } };
  await streamSimple(model, normalizeContext({ messages: [{ role: 'user', content: 'OK', timestamp: 1 }] }),
    productionThinkingOptions(options, configured)).result();
  expect(payloads).toHaveLength(1);
  if (configured === undefined) {
    expect(payloads[0]).not.toHaveProperty('reasoning');
    expect(payloads[0]).not.toHaveProperty('include');
  } else expect(payloads[0].reasoning).toMatchObject({ effort: configured === 'off' ? 'none' : configured });
  expect(payloads[0]).toMatchObject({ model: model.id, max_output_tokens: 32, store: false });
});

it('composes payload callbacks without mutating their payload or unrelated fields', async () => {
  const payload = { thinking: { type: 'disabled' }, enable_thinking: false, reasoning_effort: 'none',
    include: ['reasoning.encrypted_content', 'message.output_text.logprobs'], store: false };
  const options = productionThinkingOptions({ onPayload: async () => payload }, undefined);
  expect(await options.onPayload!({}, model)).toEqual({ include: ['message.output_text.logprobs'], store: false });
  expect(payload).toHaveProperty('thinking');
  expect(payload.include).toHaveLength(2);
});
