import { expect, it } from 'vitest';
import { openExecutorContractFixture } from '../../helpers/p03-7/check-executor-contract.ts';
import { validateCheckResultSaveInput } from '../../../packages/core/src/ports/verification-store.ts';

it('persists a bounded plain-text summary while keeping the complete failed process output artifact', async () => {
  const f = await openExecutorContractFixture('node');
  try {
    const input = f.input();
    const check = input.plan.selectedChecks[0]!;
    const script = `process.stderr.write('x'.repeat(14000)+'\\u001b[31m失败😀\\u001b[0m\\u0000');console.log('SHIPLOOP_NODE_CHECK_RESULT='+JSON.stringify({schemaVersion:1,protocol:'shiploop.node-check',collected:true,testCount:2,targets:${JSON.stringify(input.targets)}}));process.exitCode=1;`;
    const result = await f.executor.start({ ...input, plan: { status: 'ready', selectedChecks: [{ ...check, argv: [process.execPath, '-e', script] }] } });
    expect(result.status).toBe('failed');
    const saved = f.recording.resultRecords()[0]!;
    expect(() => validateCheckResultSaveInput(saved)).not.toThrow();
    expect([...String(saved.outputTail)].length).toBeLessThanOrEqual(8192);
    expect(saved.outputTail).toContain('失败😀');
    expect(saved.outputTail).not.toMatch(/[\u0000\u001b]/);
    const evidence = result.results[0]!.evidence!;
    expect(evidence.output!.sizeBytes).toBeGreaterThan(14000);
    expect(evidence.tail).toContain('\u001b[31m');
    expect(evidence.integrity.complete).toBe(true);
  } finally { f.close(); }
});
