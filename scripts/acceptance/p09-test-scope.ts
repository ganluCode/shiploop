/** P09 actual trusted registry collection. Selecting a file never proves execution. */
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

export const P09_REQUIRED_FEATURES = ['P09-7','P09-8','P09-9','P09-10','P09-11','P09-12'] as const;
const INDEX = 'test/index/phases/P09/features';
const fail = (code: string, file = ''): never => { throw Error(`p09-test-scope:${code}:${file}`); };
const sha = (body: string | Uint8Array) => createHash('sha256').update(body).digest('hex');
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>`${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  return JSON.stringify(value);
}
function safePath(root: string, file: string, kind: 'test' | 'index'): string {
  const pattern = kind === 'test' ? /^test\/(modules|phase)\/(?:[\w.-]+\/)*[\w.-]+\.test\.(ts|js)$/
    : /^test\/index\/phases\/P09\/features\/(?:[\w.-]+\/)*[\w.-]+\.json$/;
  if (!pattern.test(file) || file.split('/').some(p=>p==='.'||p==='..')) fail('unsafe_path',file);
  let current=realpathSync(root);
  for (const part of file.split('/')) { current=join(current,part); if(existsSync(current)&&lstatSync(current).isSymbolicLink())fail('symlink',file); }
  return current;
}
function bytes(root: string, file: string, kind: 'test'|'index') {
  const path=safePath(root,file,kind);
  if(!existsSync(path)||!lstatSync(path).isFile())fail('missing_file',file);
  return readFileSync(path);
}
function json(root: string, file: string): Record<string, unknown> {
  const data=bytes(root,file,'index');
  try { const value: unknown=JSON.parse(data.toString('utf8'));if(!value||typeof value!=='object'||Array.isArray(value))fail('invalid_json',file);return value as Record<string,unknown>; }
  catch {return fail('invalid_json',file);}
}
export interface P09TrustedTests {
  files: string[]; localFiles: string[]; phaseFiles: string[];
  featureFiles: Record<string,string[]>; sources: Record<string,string[]>; inputDigests: Record<string,string>;
  blocked: {file:string;source:string;reason:string;status:'not_run'}[];
}
export function collectP09TrustedTests(root: string, options: {requiredFeatures?: readonly string[]}={}): P09TrustedTests {
  const base=join(realpathSync(root),INDEX);
  if(!existsSync(base)||lstatSync(base).isSymbolicLink()||!lstatSync(base).isDirectory())fail('missing_index_root');
  const features=readdirSync(base).sort();
  if(features.some(f=>!/^P09-\d+$/.test(f)))fail('invalid_feature_directory');
  for(const feature of options.requiredFeatures??P09_REQUIRED_FEATURES){
    if(!/^P09-\d+$/.test(feature)||!features.includes(feature)||!existsSync(join(base,feature,'feature.json')))fail('required_feature_missing',feature);
  }
  const files=new Set<string>(),local=new Set<string>(),phase=new Set<string>();
  const featureFiles:Record<string,string[]>={},sources:Record<string,string[]>={},inputDigests:Record<string,string>={};
  const blocked:P09TrustedTests['blocked']=[];
  function read(file:string){const value=json(root,file);inputDigests[file]=sha(bytes(root,file,'index'));return value;}
  function registry(value:Record<string,unknown>,source:string,phaseOnly:boolean){
    if(value.schema_version!==2||!Array.isArray(value.projects)||value.projects.length!==1)fail('invalid_registry',source);
    const p=(value.projects as unknown[])[0] as {id?:unknown;tests?:unknown};
    if(!p||p.id!=='shiploop'||!Array.isArray(p.tests))fail('empty_selection',source);
    const tests=p.tests as unknown[];
    if(!tests.length){if(phaseOnly){blocked.push({file:source,source,reason:'empty_phase_selection',status:'not_run'});return;}fail('empty_selection',source);}
    const seen=new Set<string>();
    for(const item of tests){
      if(!item||typeof item!=='object'||Array.isArray(item))fail('invalid_selection',source);
      const test=item as {file?:unknown;all?:unknown;cases?:unknown;level?:unknown};
      if(Object.keys(test).some(k=>!['file','all','cases','level'].includes(k))||typeof test.file!=='string')fail('invalid_selection',source);
      const file=test.file as string;
      const caseSelection=Array.isArray(test.cases)&&test.cases.length>0&&test.cases.every((c:unknown)=>typeof c==='string'&&c.trim());
      if(test.all===true?test.cases!==undefined:!phaseOnly||!caseSelection)fail('whole_file_selection_required',source);
      if(test.level!==undefined&&!['unit','integration','task'].includes(String(test.level)))fail('invalid_level',source);
      // Legacy sidecars sometimes name helpers rather than runnable tests. Keep a
      // diagnostic blocker; do not pass helpers to Vitest or count them as coverage.
      if(phaseOnly&&/^test\/helpers\/(?:[\w.-]+\/)*[\w.-]+\.(ts|mjs|js)$/.test(file)&&!file.split('/').includes('..')){
        blocked.push({file,source,reason:'non_executable_phase_asset',status:'not_run'});continue;
      }
      const path=safePath(root,file,'test');
      // Supported legacy case selections conservatively select the whole actual
      // test file. Deduplication retains every source; no case silently disappears.
      if(seen.has(file))fail('duplicate_reference',source);seen.add(file);
      if(!existsSync(path)&&phaseOnly&&file.startsWith('test/phase/')){
        blocked.push({file,source,reason:'phase_asset_missing',status:'not_run'});continue;
      }
      inputDigests[file]=sha(bytes(root,file,'test'));files.add(file);
      (phaseOnly?phase:local).add(file);(sources[file]??=[]).push(source);
    }
  }
  for(const feature of features){
    const dir=`${INDEX}/${feature}`,manifest=read(`${dir}/feature.json`);
    if(manifest.schema_version!==1||manifest.kind!=='feature'||(manifest.phase!==undefined&&manifest.phase!=='P09')||(manifest.feature!==undefined&&manifest.feature!==feature)||!Array.isArray(manifest.tasks)||!manifest.tasks.length)fail('invalid_manifest',feature);
    const taskDir=join(base,feature,'tasks');
    if(!existsSync(taskDir)||lstatSync(taskDir).isSymbolicLink()||!lstatSync(taskDir).isDirectory())fail('missing_tasks',feature);
    const actual=readdirSync(taskDir).sort(),declared:string[]=[];
    const before=new Set(files);
    for(const value of manifest.tasks as unknown[]){
      const task=value as {task_id?:unknown;index?:unknown};
      if(!task||typeof task.task_id!=='string'||!/^F-\d{3}$/.test(task.task_id)||task.index!==`${dir}/tasks/${task.task_id}.json`)fail('invalid_task_path',feature);
      const name=`${task.task_id}.json`;if(declared.includes(name))fail('duplicate_task',feature);declared.push(name);
      const index=read(task.index as string);if(index.task_id!==task.task_id)fail('task_identity',task.task_id as string);
      registry(index,task.index as string,false);
    }
    if(canonical(actual)!==canonical(declared.sort()))fail('task_manifest_mismatch',feature);
    for(const name of readdirSync(join(base,feature)).filter(f=>f.endsWith('.json')&&f!=='feature.json').sort()){
      const file=`${dir}/${name}`,value=read(file);
      // Handoff documents carry metadata, not authority to select tests.
      if(Object.hasOwn(value,'projects'))registry(value,file,true);
    }
    featureFiles[feature]=[...files].filter(file=>!before.has(file)||sources[file]?.some(s=>s.startsWith(dir+'/'))).sort();
  }
  if(!files.size)fail('empty_selection');
  return {files:[...files].sort(),localFiles:[...local].sort(),phaseFiles:[...phase].sort(),featureFiles,
    sources:Object.fromEntries(Object.entries(sources).map(([f,s])=>[f,[...new Set(s)].sort()])),inputDigests,blocked};
}
export interface P09Regression {file:string;category:string;reason:string}
export const P09_REQUIRED_REGRESSIONS:readonly P09Regression[]=[
  {file:'test/modules/runtime/p03-6-execution-input-binding.test.ts',category:'runtime-port',reason:'Frozen Runtime input and workspace boundary'},
  {file:'test/modules/cli/app-cli-config-execute.test.ts',category:'cli',reason:'Public CLI configuration to execution path'},
  {file:'test/modules/configuration/effective-settings-merge.test.ts',category:'configuration',reason:'Effective strategy and scope precedence'},
  {file:'test/modules/runtime/production-pi-config.test.ts',category:'pi-config',reason:'Pi settings and existing route compatibility'},
  {file:'test/modules/scheduling/p05-4-f003-concurrent-dispatch.test.ts',category:'concurrency',reason:'Concurrent scheduler ownership and admission'},
  {file:'test/modules/recovery/work-resource-renewal.test.ts',category:'recovery',reason:'Recovery lease renewal'},
  {file:'test/modules/runtime/p04-1-pi-composition.test.ts',category:'pi-default',reason:'Pi default route and Runtime composition'},
  {file:'test/modules/runtime/p04-4-f007-composition-root.test.ts',category:'host',reason:'Host production runtime assembly'},
  {file:'test/modules/runtime/production-command-tools.test.ts',category:'default-tools',reason:'Default command tools and ownership'},
  {file:'test/modules/runtime/production-pi-controls.test.ts',category:'stop',reason:'Pi stop and control compatibility'},
  {file:'test/modules/runtime/p04-5-work-recording-query.test.ts',category:'recording',reason:'Session recording reads and bounds'},
  {file:'test/modules/runtime/p04-3-failure-routing-integration.test.ts',category:'routing',reason:'Runtime routing and failed chain'},
  {file:'test/modules/storage/sqlite/p06-6-f008-metadata-migration-compat.test.ts',category:'legacy-config',reason:'Existing configuration migration compatibility'},
  {file:'test/modules/verification/p03-7-f005-node-task-verification.test.ts',category:'verification',reason:'Nonempty trusted check report protocol'},
  {file:'test/modules/scheduling/p03-4-work-resources.test.ts',category:'leases',reason:'Resource lease and owner fencing'},
  {file:'test/modules/verification/task-commit-recovery.test.ts',category:'git-delivery',reason:'Commit recovery and saved receipt'},
  {file:'test/modules/notifications/p07-4-f008-notification-runtime.test.ts',category:'notifications',reason:'Durable outbox and replay'},
];
const conditional:readonly P09Regression[]=[
  {file:'test/modules/workspace/p03-10-git-worktree-negatives.test.ts',category:'git-matrix',reason:'Git/worktree failure and cleanup matrix'},
  {file:'test/modules/recovery/p04-9-f007-dispatch-crash-windows.test.ts',category:'dispatch-matrix',reason:'Dispatch crash recovery and late owner'},
  {file:'test/modules/storage/sqlite/sqlite-migration-runner.test.ts',category:'migration',reason:'Migration transaction constraints'},
];
export function selectP09TestScope(root:string,trusted:P09TrustedTests,options:{fullRegression?:boolean;changedPaths?:readonly string[]}={}){
  const changedPaths=[...new Set(options.changedPaths??[])].sort();
  if(changedPaths.some(p=>!p||p.startsWith('/')||p.includes('\\')||p.split('/').some(x=>x==='..'||x==='.')))fail('unsafe_diff');
  const matches=(pattern:RegExp)=>changedPaths.some(p=>pattern.test(p));
  const requiredRegressions=[...P09_REQUIRED_REGRESSIONS,...conditional.filter(r=>r.category==='git-matrix'?matches(/git|worktree/):r.category==='dispatch-matrix'?matches(/lock|dispatch|stop|lease|concurr/):matches(/migrat/))];
  const indexed=Object.values(trusted.featureFiles).flat();
  for(const file of [...indexed,...trusted.localFiles,...trusted.phaseFiles])if(!trusted.files.includes(file))fail('required_index_omitted',file);
  const candidates=[...new Set([...trusted.files,...requiredRegressions.map(r=>r.file)])].sort();
  if(!candidates.length)fail('empty_selection');
  const inputDigests={...trusted.inputDigests};
  for(const file of candidates){
    const current=sha(bytes(root,file,'test'));
    if(inputDigests[file]&&inputDigests[file]!==current)fail('scope_input_changed',file);
    inputDigests[file]=current;
  }
  const must=new Map(requiredRegressions.map(r=>[r.file,r.reason]));
  const selected=candidates.filter(file=>options.fullRegression===true||trusted.files.includes(file)||must.has(file));
  const selectedSet=new Set(selected);
  const selectedReasons=Object.fromEntries(selected.map(file=>[file,must.get(file)??'P09 trusted current-stage local/Phase selection']));
  const sources=Object.fromEntries(candidates.map(file=>[file,trusted.sources[file]??['scripts/acceptance/p09-test-scope.ts:P09_REQUIRED_REGRESSIONS']]));
  return {schemaVersion:1,policy:options.fullRegression?'full-trusted-union':'p09-affected',candidates,selected,selectedReasons,sources,inputDigests,changedPaths,
    requiredRegressions,deferred:candidates.filter(f=>!selectedSet.has(f)).map(file=>({file,status:'not_run' as const,source:sources[file]!.join(','),reason:'Outside reviewed default impact; full regression requires explicit selection'})),
    blocked:trusted.blocked,runnable:trusted.blocked.length===0,
    engineeringChecks:[{id:'typecheck',argv:['npm','run','typecheck']},{id:'boundaries',argv:['npm','run','check:boundaries']},{id:'build',argv:['npm','run','build']}],
    fullRegression:{enabled:options.fullRegression===true,status:options.fullRegression?'selected':'not_run',command:['npm','test']}};
}
export function digestP09TestScope(scope:ReturnType<typeof selectP09TestScope>){return sha(canonical(scope));}
