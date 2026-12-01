import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const featureRoot = 'test/index/phases/P09/features';

describe('P09 可信索引前置完整性', () => {
  for (const feature of ['P09-7', 'P09-8', 'P09-9', 'P09-10', 'P09-11', 'P09-12']) {
    it(`${feature} 提供可信 Feature 清单及其声明的 Task 索引`, () => {
      const path = `${featureRoot}/${feature}/feature.json`;
      expect(existsSync(path), `缺少 ${path}`).toBe(true);
      const manifest: unknown = JSON.parse(readFileSync(path, 'utf8'));
      expect(manifest).toMatchObject({ schema_version: 1, kind: 'feature' });
      const tasks = (manifest as { tasks: { task_id: string; index: string }[] }).tasks;
      expect(Array.isArray(tasks)).toBe(true);
      expect(tasks.length).toBeGreaterThan(0);
      for (const task of tasks) {
        expect(task.index).toBe(`${featureRoot}/${feature}/tasks/${task.task_id}.json`);
        expect(existsSync(task.index), `缺少 ${task.index}`).toBe(true);
      }
    });
  }
});

import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectP09TrustedTests, selectP09TestScope, digestP09TestScope, P09_REQUIRED_REGRESSIONS } from '../../../../scripts/acceptance/p09-test-scope.ts';

function indexFixture(run: (root: string, write: (file: string, value: unknown) => void) => void) {
  const root = mkdtempSync(join(tmpdir(), 'p09-scope-'));
  const write = (file: string, value: unknown) => { const p = join(root, file); mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, typeof value === 'string' ? value : JSON.stringify(value)); };
  write('test/modules/example.test.ts', "import {it} from 'vitest'; it('example',()=>{});");
  write('test/index/phases/P09/features/P09-7/feature.json', {schema_version:1,kind:'feature',phase:'P09',feature:'P09-7',tasks:[{task_id:'F-001',index:'test/index/phases/P09/features/P09-7/tasks/F-001.json'}]});
  write('test/index/phases/P09/features/P09-7/tasks/F-001.json', {schema_version:2,task_id:'F-001',projects:[{id:'shiploop',tests:[{file:'test/modules/example.test.ts',all:true,level:'unit'}]}]});
  try {run(root, write);} finally {rmSync(root,{recursive:true,force:true});}
}
const narrow = { requiredFeatures: ['P09-7'] };
const taskIndex = 'test/index/phases/P09/features/P09-7/tasks/F-001.json';

describe('P09 trusted scope collection and fail-closed selection', () => {
  it('deduplicates complete indexes while retaining local/Phase provenance', () => indexFixture((root,write) => {
    write('test/phase/p09/example.test.ts', "import {it} from 'vitest'; it('phase',()=>{});");
    write('test/index/phases/P09/features/P09-7/phase-integration.json',{schema_version:2,projects:[{id:'shiploop',tests:[{file:'test/phase/p09/example.test.ts',all:true,level:'integration'},{file:'test/modules/example.test.ts',all:true,level:'integration'}]}]});
    const collected=collectP09TrustedTests(root,narrow);
    expect(collected.files).toEqual(['test/modules/example.test.ts','test/phase/p09/example.test.ts']);
    expect(collected.sources['test/modules/example.test.ts']).toHaveLength(2);
    expect(collected.phaseFiles).toEqual(['test/modules/example.test.ts','test/phase/p09/example.test.ts']);
  }));
  it('rejects a missing required Feature instead of silently reducing scope',()=>indexFixture(root=>{
    expect(()=>collectP09TrustedTests(root)).toThrow('required_feature_missing');
  }));
  it.each(['broken-json','empty','undeclared','path-escape','symlink','missing-test','invalid-project','all-and-cases'])('rejects %s indexes',mode=>indexFixture((root,write)=>{
    if(mode==='broken-json')write(taskIndex,'{bad');
    if(mode==='empty')write(taskIndex,{schema_version:2,task_id:'F-001',projects:[{id:'shiploop',tests:[]}]});
    if(mode==='undeclared')write(taskIndex.replace('F-001','F-002'),{});
    if(mode==='path-escape')write(taskIndex,{schema_version:2,task_id:'F-001',projects:[{id:'shiploop',tests:[{file:'test/modules/../../outside.test.ts',all:true}]}]});
    if(mode==='symlink'){write('test/modules/target.test.ts','');rmSync(join(root,'test/modules/example.test.ts'));symlinkSync('target.test.ts',join(root,'test/modules/example.test.ts'));}
    if(mode==='missing-test')rmSync(join(root,'test/modules/example.test.ts'));
    if(mode==='invalid-project')write(taskIndex,{schema_version:2,task_id:'F-001',projects:[{id:'foreign',tests:[{file:'test/modules/example.test.ts',all:true}]}]});
    if(mode==='all-and-cases')write(taskIndex,{schema_version:2,task_id:'F-001',projects:[{id:'shiploop',tests:[{file:'test/modules/example.test.ts',all:true,cases:['x']}]}]});
    expect(()=>collectP09TrustedTests(root,narrow)).toThrow('p09-test-scope:');
  }));
  it('selects every current-stage indexed test regardless of its directory',()=>indexFixture((root,write)=>{
    for(const regression of P09_REQUIRED_REGRESSIONS)write(regression.file,"import {it} from 'vitest'; it('regression',()=>{});");
    const scope=selectP09TestScope(root,collectP09TrustedTests(root,narrow));
    expect(scope.selected).toContain('test/modules/example.test.ts');
  }));
  it('keeps missing declared Phase assets blocked/not_run rather than fabricating files',()=>indexFixture((root,write)=>{
    write('test/index/phases/P09/features/P09-7/phase-integration.json',{schema_version:2,projects:[{id:'shiploop',tests:[{file:'test/phase/p09/missing.test.ts',all:true,level:'integration'}]}]});
    const scope=collectP09TrustedTests(root,narrow);
    expect(scope.blocked).toEqual([expect.objectContaining({file:'test/phase/p09/missing.test.ts',status:'not_run',reason:'phase_asset_missing'})]);
    expect(scope.files).not.toContain('test/phase/p09/missing.test.ts');
  }));
  it('partitions every existing file, selects necessary regressions, keeps full explicit and summaries stable',()=>{
    const collected=collectP09TrustedTests(process.cwd());
    const normal=selectP09TestScope(process.cwd(),collected);
    expect(normal.fullRegression).toMatchObject({enabled:false,status:'not_run'});
    expect(normal.selected.length).toBe(new Set(normal.selected).size);
    expect([...normal.selected,...normal.deferred.map(x=>x.file)].sort()).toEqual(normal.candidates);
    expect(normal.deferred.every(x=>x.status==='not_run'&&x.source.length&&x.reason.length)).toBe(true);
    for(const item of P09_REQUIRED_REGRESSIONS)expect(normal.selected).toContain(item.file);
    expect(normal.blocked).toEqual(expect.arrayContaining([expect.objectContaining({reason:'phase_asset_missing'})]));
    expect(normal.runnable).toBe(false);
    expect(normal.engineeringChecks.map(x=>x.id)).toEqual(['typecheck','boundaries','build']);
    expect(digestP09TestScope(normal)).toBe(digestP09TestScope(selectP09TestScope(process.cwd(),collected)));
    const full=selectP09TestScope(process.cwd(),collected,{fullRegression:true});
    expect(full.selected).toEqual(full.candidates);expect(full.deferred).toEqual([]);
    expect(full.fullRegression).toMatchObject({enabled:true,status:'selected',command:['npm','test']});
    expect(digestP09TestScope(full)).not.toBe(digestP09TestScope(normal));
  });
  it('adds Git/dispatch/migration matrices only from reviewed diff and refuses omitted required indexes',()=>{
    const collected=collectP09TrustedTests(process.cwd());
    const changedPaths=['packages/core/src/adapters/fs/git-commit-driver.ts','packages/core/src/application/work-dispatch.ts','packages/core/src/adapters/sqlite/migration.ts'];
    const scope=selectP09TestScope(process.cwd(),collected,{changedPaths});
    expect(scope.requiredRegressions.map(x=>x.category)).toEqual(expect.arrayContaining(['git-matrix','dispatch-matrix','migration']));
    expect(()=>selectP09TestScope(process.cwd(),{...collected,files:collected.files.filter(x=>!x.includes('/f12/'))})).toThrow('required_index_omitted');
    expect(()=>selectP09TestScope(process.cwd(),collected,{changedPaths:['../escape']})).toThrow('unsafe_diff');
  });
});

it('keeps legacy case selectors conservative and helper assets unexecutable',()=>indexFixture((root,write)=>{
  write('test/index/phases/P09/features/P09-7/phase-integration.json',{schema_version:2,projects:[{id:'shiploop',tests:[{file:'test/modules/example.test.ts',cases:['example'],level:'integration'},{file:'test/helpers/fixture.ts',cases:['scenario'],level:'integration'}]}]});
  const result=collectP09TrustedTests(root,narrow);
  expect(result.phaseFiles).toContain('test/modules/example.test.ts');
  expect(result.blocked).toEqual([expect.objectContaining({reason:'non_executable_phase_asset',status:'not_run'})]);
}));

it('rejects source drift after collection and keeps an empty Phase index blocked',()=>indexFixture((root,write)=>{
  write('test/index/phases/P09/features/P09-7/phase-integration.json',{schema_version:2,projects:[{id:'shiploop',tests:[]}]});
  const result=collectP09TrustedTests(root,narrow);
  expect(result.blocked).toEqual([expect.objectContaining({reason:'empty_phase_selection',status:'not_run'})]);
  for(const regression of P09_REQUIRED_REGRESSIONS)write(regression.file,"import {it} from 'vitest'; it('regression',()=>{});");
  write('test/modules/example.test.ts',"import {it} from 'vitest'; it('changed',()=>{});");
  expect(()=>selectP09TestScope(root,result)).toThrow('scope_input_changed');
}));
