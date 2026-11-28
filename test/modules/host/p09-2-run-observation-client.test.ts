import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../../../packages/host/src/storage/index.js', () => ({ createHostFileStore: () => ({
  readTrustedDiscovery: () => ({ port: 1234, hostInstanceId: 'host', dataRootIdentity: 'root' }),
  readTrustedAuthToken: () => 'token',
}) }));
vi.mock('../../../packages/host/src/client/http-json.js', () => ({ requestLoopbackJson: mocks.request, mapErrorResponse: () => Error('mapped') }));
vi.mock('../../../packages/host/src/contract/index.js', async importOriginal => {
  const original = await importOriginal<typeof import('../../../packages/host/src/contract/index.js')>();
  return { ...original, validateHandshakeResponse: () => ({ hostInstanceId: 'host', dataRootIdentity: 'root', capabilities: {} }) };
});
import { connectToHost } from '../../../packages/host/src/client/host-client.ts';
import { parseDebugLogQuery } from '../../../packages/host/src/runtime/http-transport.ts';

it('validates the independent observation cursor at the existing Host query boundary', () => {
  const cursor = `runobs_v1_${'b'.repeat(64)}`;
  expect(parseDebugLogQuery(`runId=run-a&observationAfter=${cursor}`)).toEqual({ runId: 'run-a', observationAfter: cursor });
  expect(() => parseDebugLogQuery('runId=run-a&observationAfter=../private')).toThrow('debug_input_invalid');
});

beforeEach(() => { mocks.request.mockReset(); });
it('HostClient accepts an additive Run summary and rejects a mismatched or malformed response', async () => {
  const node = { schemaVersion: 1, eventId: `runobs_v1_${'a'.repeat(64)}`, node: 'session.started', occurredAt: '2026-01-01T00:00:00.000Z',
    runId: 'run-a', stage: 'runtime', status: 'running', source: { kind: 'host_hook', hostInstanceId: 'host', sequence: 1 } };
  const observation = { kind: 'diagnostic_interpretation', runId: 'run-a', state: 'running', source: 'business_snapshot', completeness: 'partial',
    gaps: ['history_completeness_unknown'], nodes: [node], branches: [], lastSucceeded: [], active: [], nextActions: ['wait'], observationCursor: null, observationTruncated: false };
  mocks.request.mockResolvedValueOnce({ statusCode: 200, json: {} })
    .mockResolvedValueOnce({ statusCode: 200, json: { records: [], cursor: 0, truncated: false, oldestSequence: null, observation } })
    .mockResolvedValueOnce({ statusCode: 200, json: { records: [], cursor: 0, truncated: false, oldestSequence: null, observation: { ...observation, runId: 'other' } } })
    .mockResolvedValueOnce({ statusCode: 200, json: { records: [], cursor: 0, truncated: false, oldestSequence: null, observation: { ...observation, branches: [{}] } } })
    .mockResolvedValueOnce({ statusCode: 200, json: { records: [], cursor: 0, truncated: false, oldestSequence: null, observation: { ...observation, prompt: 'secret-body' } } });
  const client = await connectToHost({ canonicalRoot: '/tmp/test', platform: 'darwin' });
  try {
    expect((await client.debugLogs({ runId: 'run-a' })).observation).toEqual(observation);
    await expect(client.debugLogs({ runId: 'run-a' })).rejects.toMatchObject({ code: 'response_malformed' });
    await expect(client.debugLogs({ runId: 'run-a' })).rejects.toMatchObject({ code: 'response_malformed' });
    await expect(client.debugLogs({ runId: 'run-a' })).rejects.toMatchObject({ code: 'response_malformed' });
    expect(mocks.request.mock.calls.slice(1).every(call => call[0].method === 'GET')).toBe(true);
  } finally { client.close(); }
});
