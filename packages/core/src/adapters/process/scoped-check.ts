import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

type DiagnosticCode = 'required_test_missing' | 'invalid_test_target' | 'test_target_outside_workspace'
  | 'test_runner_unavailable' | 'test_report_unavailable';

/** Trusted-project test runner; path containment is not an OS sandbox. */
export function runScopedUnitCheck(input: { cwd: string; checkKey: string; targets: readonly string[] }) {
  const failed = (reason: string, code: DiagnosticCode = 'invalid_test_target', target: string | null = null) => ({ exitCode: 1,
    stdout: 'SHIPLOOP_NODE_CHECK_DIAGNOSTIC=' + JSON.stringify({ schemaVersion: 1, protocol: 'shiploop.node-check-diagnostic',
      checkKey: input.checkKey, code, target }) + '\n', stderr: `${reason}\n` });
  if (!/^[a-z][a-z0-9._-]{0,127}$/.test(input.checkKey) || !input.targets.length) return failed('Explicit check key and targets required');
  const root = realpathSync(input.cwd);
  for (const target of input.targets) {
    if (isAbsolute(target) || target.startsWith('-') || target.includes('\\')
      || target.split('/').some(part => !part || part === '.' || part === '..')) return failed('Invalid local test target');
    const path = resolve(root, target);
    if (!existsSync(path)) return failed(`Missing confirmed test target: ${target}`, 'required_test_missing', target);
    const contained = relative(root, realpathSync(path));
    if (isAbsolute(contained) || contained === '..' || contained.startsWith('../')) return failed('Test target outside workspace', 'test_target_outside_workspace');
  }
  if (!existsSync(join(root, 'node_modules/vitest/vitest.mjs'))) return failed('Test runner unavailable', 'test_runner_unavailable');
  const directory = mkdtempSync(join(tmpdir(), 'shiploop-local-check-'));
  try {
    const output = join(directory, 'result.json');
    const result = spawnSync(process.execPath, [join(root, 'node_modules/vitest/vitest.mjs'), 'run', ...input.targets,
      '--configLoader', 'native', '--reporter=json', '--outputFile', output, '--no-file-parallelism'],
    { cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 540000 });
    let report: { numTotalTests?: number; numPassedTests?: number; numFailedTests?: number; success?: boolean;
      numRuntimeErrorTestSuites?: number; testResults?: { message?: string; assertionResults?: {
        status?: string; fullName?: string; failureMessages?: string[];
      }[] }[] };
    try { report = JSON.parse(readFileSync(output, 'utf8')); }
    catch { const failure = failed('Test report unavailable', 'test_report_unavailable');
      return { ...failure, stdout: failure.stdout + (result.stdout ?? ''), stderr: `${result.stderr ?? ''}\n${failure.stderr}` }; }
    const count = report.numTotalTests;
    const suites = Array.isArray(report.testResults) ? report.testResults : [];
    const assertions = suites.flatMap(suite => suite.assertionResults ?? []);
    const executed = assertions.filter(test => test.status === 'passed' || test.status === 'failed');
    const diagnostics = suites.flatMap(suite => [suite.message ?? '',
      ...(suite.assertionResults ?? []).filter(test => test.status === 'failed')
        .map(test => [test.fullName ?? '', ...(test.failureMessages ?? [])].join('\n'))]).filter(Boolean).join('\n');
    const collected = !result.error && !result.signal && (result.status === 0 || result.status === 1)
      && Number.isSafeInteger(count) && count! > 0 && executed.length > 0 && executed.length <= count!
      && Number.isSafeInteger(report.numPassedTests) && Number.isSafeInteger(report.numFailedTests)
      && report.numPassedTests === executed.filter(test => test.status === 'passed').length
      && report.numFailedTests === executed.filter(test => test.status === 'failed').length
      && (report.numRuntimeErrorTestSuites ?? 0) === 0
      && !suites.some(suite => suite.message && !(suite.assertionResults ?? []).length);
    const coverage = executed.flatMap(test => {
      const tags = test.fullName?.match(/\[design:[a-f0-9]{16}\]/g);
      return test.status === 'passed' && tags?.length === 1 ? [tags[0]!.slice(1, -1)] : [];
    });
    return { exitCode: result.error || result.signal || result.status !== 0 || !collected || report.success !== true ? 1 : 0,
      stdout: (result.stdout ?? '') + (collected ? '\nSHIPLOOP_NODE_CHECK_RESULT=' + JSON.stringify({ schemaVersion: 1,
        protocol: 'shiploop.node-check', collected: true, testCount: count, targets: [input.checkKey, ...new Set(coverage)] }) + '\n' : ''),
      stderr: (result.stderr ?? '') + (diagnostics ? '\n' + diagnostics.slice(0, 65536) + '\n' : '') };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [checkKey = '', ...targets] = process.argv.slice(2);
  const result = runScopedUnitCheck({ cwd: process.cwd(), checkKey, targets });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
}
