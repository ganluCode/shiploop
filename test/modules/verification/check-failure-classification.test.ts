import { expect, it } from 'vitest';
import { classifyCheckFailures } from '../../../packages/core/src/application/code-attempt-budget.ts';

it('classifies only confirmed business failures as code and preserves infrastructure causes', () => {
  expect(classifyCheckFailures([
    { checkKey: 'business', status: 'failed', reason: 'check_failed', testCount: 2 },
    { checkKey: 'missing', status: 'failed', reason: 'required_test_missing', testCount: null },
    { checkKey: 'runner', status: 'error', reason: 'test_runner_unavailable', testCount: null },
    { checkKey: 'target', status: 'error', reason: 'invalid_test_target', testCount: null },
    { checkKey: 'protocol', status: 'failed', reason: 'invalid_result_protocol', testCount: null },
    { checkKey: 'unknown', status: 'failed', reason: null, testCount: 2 },
    { checkKey: 'empty', status: 'failed', reason: 'check_failed', testCount: null },
    { checkKey: 'pass', status: 'passed', reason: null, testCount: 2 },
  ])).toEqual({ business: 'code', missing: 'required_test_missing', runner: 'environment',
    target: 'configuration', protocol: 'protocol', unknown: 'unknown', empty: 'protocol' });
});
