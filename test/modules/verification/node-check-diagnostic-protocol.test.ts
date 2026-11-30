import { expect, it } from 'vitest';
import { observeNodeCheckProtocol } from '../../../packages/core/src/application/node-task-verification.ts';

const diagnostic = { schemaVersion: 1, protocol: 'shiploop.node-check-diagnostic', checkKey: 'tests',
  code: 'required_test_missing', target: 'test/modules/new.test.ts' };
async function observe(chunks: string[]) {
  const observed = await observeNodeCheckProtocol({ output: (async function* () {
    for (const text of chunks) yield { stream: 'stdout', bytes: Buffer.from(text) };
  })() } as never, ['tests']);
  for await (const _ of observed.handle.output) { /* drain before inspecting lazy reports */ }
  return observed;
}
it('accepts diagnostics split across process chunks without relying on prose', async () => {
  const line = 'SHIPLOOP_NODE_CHECK_DIAGNOSTIC=' + JSON.stringify(diagnostic);
  const result = await observe([line.slice(0, 45), line.slice(45, 90), line.slice(90)]);
  expect(result.diagnostic).toEqual(diagnostic);
  expect(result.report).toBeNull();
  expect(result.invalidDiagnostic).toBe(false);
});
it.each(['wrong-check', 'conflicting', 'mixed', 'malformed'])('rejects ambiguous or unbound diagnostics: %s', async mode => {
  const line = 'SHIPLOOP_NODE_CHECK_DIAGNOSTIC=' + JSON.stringify(diagnostic) + '\n';
  const extra = mode === 'mixed' ? 'SHIPLOOP_NODE_CHECK_RESULT={"schemaVersion":1,"protocol":"shiploop.node-check","collected":true,"testCount":1,"targets":["tests"]}\n'
    : mode === 'malformed' ? 'SHIPLOOP_NODE_CHECK_DIAGNOSTIC={broken}\n'
      : 'SHIPLOOP_NODE_CHECK_DIAGNOSTIC=' + JSON.stringify({ ...diagnostic, checkKey: mode === 'wrong-check' ? 'other' : 'tests', target: 'test/modules/other.test.ts' }) + '\n';
  const result = await observe([mode === 'wrong-check' ? extra : line + extra]);
  expect(result.invalidDiagnostic).toBe(true);
  expect(result.diagnostic).toBeNull();
  expect(result.report).toBeNull();
});
