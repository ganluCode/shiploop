// The matrix only accepts the explicit Node major selected for a cell.
// Parse the repository's caret ranges rather than silently changing engines.
export function isP09NodeVersionSupported(version: string, major: 22 | 24 | 26, engines: string): boolean {
  const actual = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!actual || Number(actual[1]) !== major) return false;
  const ranges = engines.split('||').map(value => /^\s*\^(\d+)\.(\d+)\.(\d+)\s*$/.exec(value));
  if (ranges.some(range => range === null)) throw new Error('unsupported Node engines expression');
  return ranges.some(range => {
    if (!range || Number(range[1]) !== major) return false;
    const minor = Number(actual[2]);
    const patch = Number(actual[3]);
    const minMinor = Number(range[2]);
    const minPatch = Number(range[3]);
    return minor > minMinor || (minor === minMinor && patch >= minPatch);
  });
}

export type MatrixMode = 'offline' | 'live';
export type MatrixRuntime = 'pi' | 'codex' | 'claude';
export interface MatrixCell { id?: string; runtime: MatrixRuntime; mode: MatrixMode; tests: readonly string[]; major?: 22|24|26; repo?: string; bin?: string; environment?: Record<string,string>; identity?: Record<string,string> }
export interface MatrixOptions { sourceRoot:string; outputRoot:string; runId:string; identity:{commit:string;lockDigest:string;scopeDigest:string}; engines:string; nodeExecutables:Partial<Record<22|24|26,string>>; npmCli:string; cells:readonly MatrixCell[]; stepTimeoutMs:number; totalTimeoutMs:number }
export interface MatrixStepResult { exitCode:number|null; signal:string|null; timedOut:boolean; stoppedVerified:boolean; durationMs:number; reason?:string }
export interface MatrixDependencies { now:()=>number; verifySource:()=>Promise<void>; available:(cell:MatrixCell)=>Promise<string|null>; prepare:(cell:MatrixCell,step:string)=>Promise<void>; probe:(cell:MatrixCell)=>Promise<{version:string;platform:string;executableDigest:string}>; execute:(cell:MatrixCell,step:string,timeoutMs:number)=>Promise<MatrixStepResult>; save:(report:MatrixReport)=>void }
export interface MatrixReport { status:'passed'|'failed'|'not_run'; cells:MatrixCellRecord[]; identity:MatrixOptions['identity']; runId:string; startedAt:number; endedAt:number }
export interface MatrixCellRecord { cell:MatrixCell; status:'passed'|'failed'|'not_run'; reason:string|null; identity:Record<string,string>|null; steps:{step:string;result:MatrixStepResult|null}[] }
const MATRIX_STEPS=['snapshot-clone','snapshot-checkout','install','native-sqlite','build','artifact-smoke','tests'] as const;
const validTest=(f:string)=>/^test\/(modules|phase)\/(?:[\w.-]+\/)*[\w.-]+\.test\.(ts|js)$/.test(f);
function assertMatrixOptions(options:MatrixOptions){
 if(!options.sourceRoot||!options.outputRoot||options.outputRoot.startsWith(options.sourceRoot+'/')||options.outputRoot===options.sourceRoot)throw Error('matrix_output_inside_source');
 if(!Number.isFinite(options.stepTimeoutMs)||options.stepTimeoutMs<1||!Number.isFinite(options.totalTimeoutMs)||options.totalTimeoutMs<1)throw Error('invalid_matrix_budget');
 if(!/^[a-f0-9]{40}$/.test(options.identity.commit)||![options.identity.lockDigest,options.identity.scopeDigest].every(x=>/^[a-f0-9]{64}$/.test(x)))throw Error('invalid_matrix_identity');
 const seen=new Set<string>();for(const cell of options.cells){const id=cell.id??`${cell.runtime}:${cell.mode}:${cell.major??''}`;if(seen.has(id))throw Error('duplicate_matrix_cell');seen.add(id);if(cell.tests.some(f=>!validTest(f)))throw Error('unsafe_matrix_test');}
}
export async function runP09NodeMatrix(options:MatrixOptions,deps:MatrixDependencies):Promise<MatrixReport>{
 assertMatrixOptions(options);await deps.verifySource();const started=deps.now();const initial={schemaVersion:1,status:'not_run' as const,cells:[],identity:options.identity,runId:options.runId,startedAt:started,endedAt:started};deps.save(initial);
 const records:MatrixCellRecord[]=[];let fatal=false;
 for(const original of options.cells){const major=original.major??(original.runtime==='pi'?22:22) as 22|24|26;const cell={...original,id:original.id??`${original.runtime}:${original.mode}:${major}`,major};
   const rec:MatrixCellRecord={cell,status:'not_run',reason:null,identity:null,steps:[]};records.push(rec);
   if(fatal){rec.reason='prior_failure';continue;}
   if(original.mode==='live'){rec.reason='live_authorization_required';continue;}
   if(!options.nodeExecutables[major]){rec.reason='missing_node';continue;}

   if(deps.now()-started>=options.totalTimeoutMs){rec.status='failed';rec.reason='total_budget_exhausted';fatal=true;continue;}
   const missing=await deps.available(cell);if(missing){rec.reason=missing;continue;}
   let probe;try{probe=await deps.probe(cell);}catch{rec.status='failed';rec.reason='probe_failed';fatal=true;continue;}
   if(!isP09NodeVersionSupported(probe.version,major,options.engines)){rec.reason='unsupported_node_version';continue;}
   rec.identity={commit:options.identity.commit,lockDigest:options.identity.lockDigest,scopeDigest:options.identity.scopeDigest,version:probe.version,platform:probe.platform,executableDigest:probe.executableDigest};
   rec.cell={...cell,repo:`${options.outputRoot}/${options.runId}/${cell.id}/repo`,bin:`${options.outputRoot}/${options.runId}/${cell.id}/bin`,environment:{HOME:`${options.outputRoot}/${options.runId}/${cell.id}/home`,PATH:`${options.outputRoot}/${options.runId}/${cell.id}/bin:${options.npmCli}`,NODE_PATH:undefined as unknown as string},identity:options.identity};
   for(const step of MATRIX_STEPS){if(deps.now()-started>=options.totalTimeoutMs){rec.status='failed';rec.reason='total_budget_exhausted';fatal=true;break;}try{await deps.prepare(rec.cell,step);const remaining=options.totalTimeoutMs-(deps.now()-started);if(remaining<=0){rec.status='failed';rec.reason='total_budget_exhausted';fatal=true;break;}const result=await deps.execute(rec.cell,step,Math.min(options.stepTimeoutMs,remaining));rec.steps.push({step,result});if(result.exitCode!==0||result.timedOut||!result.stoppedVerified||result.signal){rec.status='failed';rec.reason=result.timedOut?'timeout':result.stoppedVerified?'step_failed':'stop_unconfirmed';fatal=true;break;}}catch{rec.steps.push({step,result:null});rec.status='failed';rec.reason='step_failed';fatal=true;break;}}
   if(rec.status==='not_run' && rec.reason===null)rec.status='passed';
 }
 const status:MatrixReport['status']=fatal?'failed':records.some(r=>r.status==='not_run')?'not_run':records.some(r=>r.status==='passed')?'passed':'not_run';const report:MatrixReport={status,cells:records,identity:options.identity,runId:options.runId,startedAt:started,endedAt:deps.now()};deps.save(report);return report;
}
