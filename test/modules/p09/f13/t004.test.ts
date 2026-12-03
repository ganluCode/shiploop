import { describe, expect, it } from 'vitest';

// The matrix entry point must exist independently of the later Phase runner.
// Dynamic import keeps the missing capability visible as an assertion failure.
describe('P09 Node compatibility matrix', () => {
  it('exports a matrix executor for the Phase integration', async () => {
    const matrix = await import('../../../../scripts/acceptance/p09-node-matrix.ts').catch(() => null);
    expect(matrix?.runP09NodeMatrix).toBeTypeOf('function');
  });

  it('checks the actual Node version against the selected major and repository engines', async () => {
    const matrix = await import('../../../../scripts/acceptance/p09-node-matrix.ts');
    const engines = '^22.19.0 || ^24.14.1 || ^26.7.0';
    expect(matrix.isP09NodeVersionSupported('v22.19.0', 22, engines)).toBe(true);
    expect(matrix.isP09NodeVersionSupported('v24.14.1', 24, engines)).toBe(true);
    expect(matrix.isP09NodeVersionSupported('v26.7.0', 26, engines)).toBe(true);
    expect(matrix.isP09NodeVersionSupported('v22.18.9', 22, engines)).toBe(false);
    expect(matrix.isP09NodeVersionSupported('v24.14.0', 24, engines)).toBe(false);
    expect(matrix.isP09NodeVersionSupported('v26.7.0', 24, engines)).toBe(false);
    expect(matrix.isP09NodeVersionSupported('v26.7.0-rc.1', 26, engines)).toBe(false);
  });
});

import { runP09NodeMatrix, type MatrixDependencies, type MatrixOptions, type MatrixCell, type MatrixStepResult } from '../../../../scripts/acceptance/p09-node-matrix.ts';
const passed=():MatrixStepResult=>({exitCode:0,signal:null,timedOut:false,stoppedVerified:true,durationMs:1});
function matrixFixture() {
  let now=0,active=0,peak=0;
  const calls:{id:string;step:string;cell:MatrixCell;timeout:number}[]=[];
  const options:MatrixOptions={sourceRoot:'/fixture/source',outputRoot:'/fixture/output',runId:'fixture',
    identity:{commit:'a'.repeat(40),lockDigest:'b'.repeat(64),scopeDigest:'c'.repeat(64)},
    engines:'^22.19.0 || ^24.14.1 || ^26.7.0',nodeExecutables:{22:'/nodes/22/node',24:'/nodes/24/node',26:'/nodes/26/node'},
    npmCli:'/npm/npm-cli.js',cells:[{runtime:'pi',mode:'offline',major:22,tests:['test/modules/example.test.ts']},{runtime:'pi',mode:'offline',major:24,tests:['test/modules/example.test.ts']},{runtime:'pi',mode:'offline',major:26,tests:['test/modules/example.test.ts']}],stepTimeoutMs:100,totalTimeoutMs:1000};
  const deps:MatrixDependencies={now:()=>now,verifySource:async()=>{},available:async()=>null,
    prepare:async()=>{},probe:async(cell)=>({version:`v${cell.major}.${cell.major===22?'19.0':cell.major===24?'14.1':'7.0'}`,platform:'darwin',executableDigest:'d'.repeat(64)}),
    execute:async(cell,step,timeout)=>{active++;peak=Math.max(peak,active);calls.push({id:cell.id!,step,cell,timeout});await Promise.resolve();active--;now+=1;return passed();},save:()=>{}};
  return {options,deps,calls,advance:(ms:number)=>{now+=ms;},peak:()=>peak};
}

describe('P09 serial Node matrix orchestration with controlled process substitutes',()=>{
  it('uses isolated dependency/HOME/cache/data roots and selected Node for each sequential unit',async()=>{
    const f=matrixFixture();const result=await runP09NodeMatrix(f.options,f.deps);
    expect(result.status).toBe('passed');expect(result.cells).toHaveLength(3);expect(f.peak()).toBe(1);
    expect(new Set(result.cells.map(c=>c.cell.repo)).size).toBe(3);
    expect(new Set(result.cells.map(c=>c.cell.environment!.HOME)).size).toBe(3);
    for(const record of result.cells){expect(record.steps.map(s=>s.step)).toEqual(['snapshot-clone','snapshot-checkout','install','native-sqlite','build','artifact-smoke','tests']);
      expect(record.cell.environment!.PATH.startsWith(record.cell.bin!)).toBe(true);expect(record.identity?.executableDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(record.cell.identity).toEqual(f.options.identity);expect(record.cell.environment!.NODE_PATH).toBeUndefined();}
  });
  it('marks missing Node and missing build/CLI prerequisites not_run while other units continue',async()=>{
    const f=matrixFixture();delete f.options.nodeExecutables[24];f.deps.available=async c=>c.major===26?'missing_cli':null;
    const result=await runP09NodeMatrix(f.options,f.deps);
    expect(result.cells.map(c=>[c.status,c.reason])).toEqual([['passed',null],['not_run','missing_node'],['not_run','missing_cli']]);
    expect(result.status).toBe('not_run');expect(f.calls.every(c=>c.cell.major===22)).toBe(true);
  });
  it('never invokes a live cell, forwarding it to the separate authorization entry',async()=>{
    const f=matrixFixture();f.options.cells=[{runtime:'codex',mode:'live',tests:['test/modules/example.test.ts']}];
    f.deps.probe=async()=>{throw Error('must not probe live');};
    const r=await runP09NodeMatrix(f.options,f.deps);expect(f.calls).toEqual([]);
    expect(r.cells.every(c=>c.status==='not_run'&&c.reason==='live_authorization_required')).toBe(true);
  });
  it('halts after a real launch/assertion failure, preserving remaining units as not_run',async()=>{
    const f=matrixFixture();const execute=f.deps.execute;f.deps.execute=async(c,s,t)=>s==='native-sqlite'?{...passed(),exitCode:1}:execute(c,s,t);
    const r=await runP09NodeMatrix(f.options,f.deps);
    expect(r.status).toBe('failed');expect(r.cells[0]?.status).toBe('failed');expect(r.cells.slice(1).every(c=>c.reason==='prior_failure')).toBe(true);
    expect(r.cells[0]?.steps.at(-1)?.step).toBe('native-sqlite');
  });
  it.each(['timeout','stop-unknown','spawn'])('retains %s evidence and never launches the next unit',async kind=>{
    const f=matrixFixture();f.deps.execute=async()=>kind==='spawn'?{...passed(),exitCode:null,reason:'spawn_failed'}:kind==='timeout'?{...passed(),exitCode:null,timedOut:true,signal:'SIGTERM'}:{...passed(),stoppedVerified:false};
    const r=await runP09NodeMatrix(f.options,f.deps);expect(r.status).toBe('failed');expect(r.cells[0]?.steps).toHaveLength(1);expect(r.cells.slice(1).every(c=>c.status==='not_run')).toBe(true);
    expect(r.cells[0]?.steps[0]?.result).toMatchObject(kind==='timeout'?{timedOut:true}:kind==='stop-unknown'?{stoppedVerified:false}:{reason:'spawn_failed'});
  });
  it('caps each step timeout to the remaining total budget',async()=>{
    const f=matrixFixture();f.options.totalTimeoutMs=5;f.options.stepTimeoutMs=100;
    await runP09NodeMatrix(f.options,f.deps);
    expect(f.calls[0]?.timeout).toBe(5);
    expect(f.calls[1]?.timeout).toBe(4);
  });
  it('enforces the total budget and records it before the first process starts',async()=>{
    const f=matrixFixture();f.options.totalTimeoutMs=3;f.deps.probe=async()=>{f.advance(3);return {version:'v22.19.0',platform:'darwin',executableDigest:'d'.repeat(64)};};
    const saved:string[]=[];f.deps.save=r=>{saved.push(r.status);};
    const r=await runP09NodeMatrix(f.options,f.deps);expect(saved[0]).toBe('not_run');expect(f.calls).toEqual([]);
    expect(r.cells[0]?.status).toBe('failed');expect(r.cells[0]?.reason).toBe('total_budget_exhausted');expect(r.cells.slice(1).every(c=>c.status==='not_run')).toBe(true);
  });
  it('distinguishes unsupported/mismatched Node versions from a failed version probe',async()=>{
    const f=matrixFixture();f.deps.probe=async()=>({version:'v20.0.0',platform:'darwin',executableDigest:'d'.repeat(64)});
    const r=await runP09NodeMatrix(f.options,f.deps);expect(r.cells.every(c=>c.reason==='unsupported_node_version')).toBe(true);expect(f.calls).toEqual([]);
    f.deps.probe=async()=>{throw Error('probe launch failed');};expect((await runP09NodeMatrix(f.options,f.deps)).status).toBe('failed');
  });
  it('rejects bad budgets, duplicate/unsafe cells and an output root inside the source',async()=>{
    for(const change of [{stepTimeoutMs:0},{totalTimeoutMs:Infinity},{outputRoot:'/fixture/source/output'},{cells:[{runtime:'pi',mode:'offline',tests:['../escape.test.ts']}]},{cells:[...matrixFixture().options.cells,...matrixFixture().options.cells]}]){
      const f=matrixFixture();await expect(runP09NodeMatrix({...f.options,...change} as MatrixOptions,f.deps)).rejects.toThrow();expect(f.calls).toEqual([]);
    }
  });
  it('preserves source-identity failure and never starts a matrix on a dirty or changed snapshot',async()=>{
    const f=matrixFixture();f.deps.verifySource=async()=>{throw Error('source_identity_changed');};
    await expect(runP09NodeMatrix(f.options,f.deps)).rejects.toThrow('source_identity_changed');expect(f.calls).toEqual([]);
  });
});
