import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { runScopedUnitCheck } from '../../../packages/core/src/adapters/process/scoped-check.ts';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function project(body: string) {
  const root = mkdtempSync(join(tmpdir(), 'shiploop-scoped-check-')); roots.push(root);
  mkdirSync(join(root, 'test/unit'), { recursive: true });
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(join(root, 'test/unit/local.test.ts'), body);
  symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'dir');
  return root;
}
it('runs real selected tests and emits check-specific nonempty protocol evidence', () => {
  const cwd = project("import {it,expect} from 'vitest';it('real assertion',()=>expect(2+2).toBe(4));");
  const result = runScopedUnitCheck({ cwd, checkKey: 'feature-task', targets: ['test/unit/local.test.ts'] });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain('"testCount":1,"targets":["feature-task"]');
});
it('does not accept a missing path or an all-skipped suite as passing evidence', () => {
  const cwd = project("import {it} from 'vitest';it.skip('not executed',()=>{});");
  expect(runScopedUnitCheck({ cwd, checkKey: 'task', targets: ['test/missing.test.ts'] }).exitCode).toBe(1);
  expect(runScopedUnitCheck({ cwd, checkKey: 'task', targets: ['test/unit/local.test.ts'] }).exitCode).toBe(1);
  expect(runScopedUnitCheck({ cwd, checkKey: 'task', targets: ['../outside'] }).exitCode).toBe(1);
  expect(runScopedUnitCheck({ cwd, checkKey: 'task', targets: [] }).exitCode).toBe(1);
});
