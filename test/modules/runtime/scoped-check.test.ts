import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { runScopedUnitCheck } from '../../../packages/core/src/adapters/process/scoped-check.js';

function runReport(report: object, status: number) {
  const cwd = mkdtempSync(join(tmpdir(), 'scoped-report-'));
  try {
    mkdirSync(join(cwd, 'node_modules/vitest'), { recursive: true });
    writeFileSync(join(cwd, 'case.test.ts'), 'fixture');
    writeFileSync(join(cwd, 'node_modules/vitest/vitest.mjs'),
      `import {writeFileSync} from 'node:fs';
      writeFileSync(process.argv[process.argv.indexOf('--outputFile')+1], ${JSON.stringify(JSON.stringify(report))});
      process.exitCode=${status};`);
    return runScopedUnitCheck({ cwd, checkKey: 'regression', targets: ['case.test.ts'] });
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

it('only attributes one design criterion per executed passing test', () => {
  const result = runReport({ success: true, numTotalTests: 3, numPassedTests: 2, numFailedTests: 0,
    testResults: [{ assertionResults: [
      { status: 'passed', fullName: '[design:aaaaaaaaaaaaaaaa] valid' },
      { status: 'pending', fullName: '[design:bbbbbbbbbbbbbbbb] skipped' },
      { status: 'passed', fullName: '[design:cccccccccccccccc] [design:dddddddddddddddd]' },
    ] }] }, 0);
  expect(result.stdout).toContain('design:aaaaaaaaaaaaaaaa');
  expect(result.stdout).not.toMatch(/design:[bcd]/);
});

it('reports collected assertions when all tests fail and includes their diagnostics', () => {
  const result = runReport({ success: false, numTotalTests: 1, numPassedTests: 0, numFailedTests: 1,
    numRuntimeErrorTestSuites: 0, testResults: [{ assertionResults: [
      { status: 'failed', fullName: 'usage method', failureMessages: ['getSessionUsage missing'] },
    ] }] }, 1);
  expect(result.exitCode).toBe(1);
  expect(result.stdout).toContain('SHIPLOOP_NODE_CHECK_RESULT=');
  expect(result.stderr).toContain('getSessionUsage missing');
});

it('does not report skipped-only tests as collected', () => {
  const result = runReport({ success: true, numTotalTests: 1, numPassedTests: 0, numFailedTests: 0,
    testResults: [{ assertionResults: [{ status: 'pending' }] }] }, 0);
  expect(result.exitCode).toBe(1);
  expect(result.stdout).not.toContain('SHIPLOOP_NODE_CHECK_RESULT=');
});

it('keeps suite loading errors inconclusive while surfacing the cause', () => {
  const result = runReport({ success: false, numTotalTests: 0, numPassedTests: 0, numFailedTests: 0,
    numRuntimeErrorTestSuites: 1, testResults: [{ message: 'Cannot import client', assertionResults: [] }] }, 1);
  expect(result.exitCode).toBe(1);
  expect(result.stdout).not.toContain('SHIPLOOP_NODE_CHECK_RESULT=');
  expect(result.stderr).toContain('Cannot import client');
});
