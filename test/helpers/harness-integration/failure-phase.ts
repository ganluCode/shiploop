/** Explicit Phase driver. Existing isolated integration assertions retain their own real resource owners. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createCommandProcessAdapter } from '../../../packages/core/src/adapters/process/command-process.ts';
import { assertReusedReport, selectPhaseReportAssertions, digest, type FailureCase, type ReusedIdentity } from './failure-plan.ts';
export interface ReusablePhaseCheck {id:string;file:string;pattern:string;minimum:number;facts:readonly string[]}
export async function runFailureCase(scene:ReusablePhaseCheck,directory:string){
  mkdirSync(directory,{recursive:true});
  const root=process.cwd();
  const identity:ReusedIdentity={sha:execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim(),
    node:process.version,caseId:scene.id,sourceDigest:digest(readFileSync(scene.file)),planDigest:digest(JSON.stringify(scene))};
  const resultPath=join(directory,'result.json');
  const reportPath=join(directory,'vitest.json');
  writeFileSync(resultPath,JSON.stringify({status:'not_run',identity,resourceEvidence:'not_collected'}));
  const argv=[resolve('node_modules/vitest/vitest.mjs'),'run',scene.file,'--maxWorkers=1','--reporter=json',`--outputFile=${reportPath}`,'-t',scene.pattern];
  let childOutput='';
  const processes=createCommandProcessAdapter({stopGraceMs:1000,stopConfirmMs:3000});
  const handle=await processes.start({argv:[process.execPath,...argv],cwd:root,
    environment:{PATH:process.env.PATH??'/usr/bin:/bin',HOME:process.env.HOME??'/tmp'},timeoutMs:540000,maxInputBytes:65536,maxOutputBytes:65536},
    async actual=>({launchId:actual.launchId}));
  const drain=(async()=>{for await(const output of handle.output)childOutput=(childOutput+Buffer.from(output.bytes).toString('utf8')).slice(-65536);})();
  const processResult=await handle.result;await drain;
  const exit=processResult.exitCode;
  try{
    if(!processResult.stop.confirmed||processResult.reason!==null||processResult.signal!==null)throw Error('phase_process_unconfirmed');
    const bytes=readFileSync(reportPath),report=JSON.parse(bytes.toString());
    const current={...identity,sourceDigest:digest(readFileSync(scene.file)),sha:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()};
    const selectedReport=selectPhaseReportAssertions(report,scene.pattern);
    assertReusedReport(selectedReport,current,identity,exit,scene.minimum);
    writeFileSync(resultPath,JSON.stringify({status:'passed',identity,evidenceClass:'reused-integration-assertions',
      selectedAssertions:selectedReport.testResults.flatMap(s=>s.assertionResults.map(a=>({name:a.fullName,status:a.status}))),unselectedAssertions:'not_run',
      process:{identity:handle.identity,result:processResult},report:{ref:'vitest.json',sha256:digest(bytes)},assertedFacts:scene.facts,phaseAccepted:false,paidModelCalls:0},null,2)+'\n');
  }catch(cause){
    writeFileSync(join(directory,'diagnostic.txt'),childOutput);
    writeFileSync(resultPath,JSON.stringify({status:'failed',identity,exit,resourceEvidence:'not_collected',phaseAccepted:false}));
    throw new Error(`failure_phase_case_failed:${scene.id}`,{cause});
  }
}
