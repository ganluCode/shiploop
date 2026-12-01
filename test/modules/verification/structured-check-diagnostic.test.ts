import { expect, it } from 'vitest';
import { runScopedUnitCheck } from '../../../packages/core/src/adapters/process/scoped-check.ts';

it('reports a missing frozen test as a structured uncollected diagnostic', () => {
  const result = runScopedUnitCheck({ cwd: process.cwd(), checkKey: 'missing', targets: ['test/modules/nonexistent-rework.test.ts'] });
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout.trim().split('=').slice(1).join('='))).toEqual({
    schemaVersion: 1, protocol: 'shiploop.node-check-diagnostic', checkKey: 'missing',
    code: 'required_test_missing', target: 'test/modules/nonexistent-rework.test.ts',
  });
  expect(result.stdout).not.toContain('"collected":true');
});

it('distinguishes invalid target configuration from missing test implementation', () => {
  const result = runScopedUnitCheck({ cwd: process.cwd(), checkKey: 'invalid', targets: ['../outside.test.ts'] });
  expect(result.exitCode).toBe(1);
  expect(result.stdout).toContain('"code":"invalid_test_target"');
});
