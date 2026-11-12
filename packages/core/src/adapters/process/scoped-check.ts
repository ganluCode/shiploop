import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Trusted-project test runner; path containment is not an OS sandbox. */
export function runScopedUnitCheck(input: { cwd: string; checkKey: string; targets: readonly string[] }) {
  const failed = (reason: string) => ({ exitCode: 1, stdout: '', stderr: `${reason}\n` });
  if (!/^[a-z][a-z0-9._-]{0,127}$/.test(input.checkKey) || !input.targets.length) return failed('Explicit check key and targets required');
  const root = realpathSync(input.cwd);
  for (const target of input.targets) {
    if (isAbsolute(target) || target.startsWith('-') || target.includes('\\')
      || target.split('/').some(part => !part || part === '.' || part === '..')) return failed('Invalid local test target');
    const path = resolve(root, target);
    if (!existsSync(path)) return failed(`Missing confirmed test target: ${target}`);
    const contained = relative(root, realpathSync(path));
    if (isAbsolute(contained) || contained === '..' || contained.startsWith('../')) return failed('Test target outside workspace');
  }
  const directory = mkdtempSync(join(tmpdir(), 'shiploop-local-check-'));
  try {
    const output = join(directory, 'result.json');
    const result = spawnSync(process.execPath, [join(root, 'node_modules/vitest/vitest.mjs'), 'run', ...input.targets,
      '--configLoader', 'native', '--reporter=json', '--outputFile', output, '--no-file-parallelism'],
    { cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 540000 });
    let report: { numTotalTests?: number; numPassedTests?: number; success?: boolean };
    try { report = JSON.parse(readFileSync(output, 'utf8')); }
    catch { return { exitCode: 1, stdout: result.stdout ?? '', stderr: `${result.stderr ?? ''}\nTest report unavailable\n` }; }
    const count = report.numTotalTests;
    const collected = Number.isSafeInteger(count) && count! > 0 && (report.numPassedTests ?? 0) > 0;
    return { exitCode: result.error || result.signal || result.status !== 0 || !collected || report.success !== true ? 1 : 0,
      stdout: (result.stdout ?? '') + (collected ? '\nSHIPLOOP_NODE_CHECK_RESULT=' + JSON.stringify({ schemaVersion: 1,
        protocol: 'shiploop.node-check', collected: true, testCount: count, targets: [input.checkKey] }) + '\n' : ''),
      stderr: result.stderr ?? '' };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [checkKey = '', ...targets] = process.argv.slice(2);
  const result = runScopedUnitCheck({ cwd: process.cwd(), checkKey, targets });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
}
