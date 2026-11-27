import {createHash} from 'node:crypto';
import {RuntimeError, validateExecutionInputRef} from 'shiploop-core';
import type {BoundExecutionInputReader,ExecutionInputRef,RuntimeExecutionResult} from 'shiploop-core';
import type {PiSubmissionToolDefinition} from './pi-adapter.js';
import {getRuntimePromptTemplates} from './prompt-templates.js';

export async function captureRequiredInputs(reader:BoundExecutionInputReader, raw:unknown,projectId:string) {
  if (!Array.isArray(raw)||raw.length>128) throw new RuntimeError('configuration','required_inputs_invalid');
  const result:{ref:ExecutionInputRef;base64:string}[]=[];
  let bytes=0;
  const purposes=new Set<string>();
  for(const item of raw){
    const ref=validateExecutionInputRef(item,'ProductionPi.requiredInputs');
    const bound=reader.list().find(b=>b.purpose===ref.purpose&&b.artifactId===ref.artifactId&&b.version===ref.version
      &&b.contentHash===ref.contentHash&&b.sizeBytes===ref.sizeBytes&&b.locator===ref.locator);
    if(ref.projectId!==projectId||!bound||purposes.has(ref.purpose)) throw new RuntimeError('configuration','required_input_not_bound');
    purposes.add(ref.purpose);
    const body=await reader.read(ref.purpose);
    bytes+=body.content.byteLength;
    if(bytes>4_194_304||body.artifactId!==ref.artifactId||body.contentHash!==ref.contentHash||body.content.byteLength!==ref.sizeBytes
      ||createHash('sha256').update(body.content).digest('hex')!==ref.contentHash) throw new RuntimeError('configuration','required_input_integrity');
    result.push({ref,base64:Buffer.from(body.content).toString('base64')});
  }
  return result;
}

export function createRequiredInputTools(options:{refs:readonly ExecutionInputRef[];read:(ref:ExecutionInputRef)=>Promise<string>;locale:'zh-CN'|'en-US'}) {
  const templates=getRuntimePromptTemplates(options.locale);
  let blocked=false;
  function find(params:unknown) {
    const ref=options.refs.find(ref=>ref.purpose===(params as {purpose?:unknown})?.purpose);
    if(!ref) throw new Error('required_input_not_bound');
    return ref;
  }
  const tools:PiSubmissionToolDefinition[]=[{
    name:'read_required_input',label:'read_required_input',executionMode:'sequential',
    description:templates.render('runtime/tools/read_required_input.md'),
    parameters:{type:'object',properties:{purpose:{type:'string'}},required:['purpose'],additionalProperties:false},
    async execute(_id,params,signal){
      signal?.throwIfAborted();const ref=find(params);const text=await options.read(ref);
      const content=Buffer.from(text,'utf8');
      if(content.length!==ref.sizeBytes||createHash('sha256').update(content).digest('hex')!==ref.contentHash) throw new Error('required_input_integrity');
      const verification={purpose:ref.purpose,artifactId:ref.artifactId,sha256:ref.contentHash,sizeBytes:ref.sizeBytes,verified:true};
      return{content:[{type:'text',text:JSON.stringify(verification)},{type:'text',text}],details:verification};
    },
  },{
    name:'report_input_blocked',label:'report_input_blocked',executionMode:'sequential',
    description:templates.render('runtime/tools/report_input_blocked.md'),
    parameters:{type:'object',properties:{purpose:{type:'string'},reason:{type:'string',enum:['unavailable','unreadable','unmapped']}},required:['purpose','reason'],additionalProperties:false},
    async execute(_id,params,signal){
      signal?.throwIfAborted();const {purpose,reason}=params as {purpose?:unknown;reason?:unknown};
      if(typeof purpose!=='string'||!purpose.trim()||purpose.length>128) throw new Error('input_blocker_invalid');
      if(!['unavailable','unreadable','unmapped'].includes(String(reason))) throw new Error('input_blocker_invalid');
      blocked=true;return{content:[{type:'text',text:templates.render('runtime/input-blocked.md')}],details:{blocked:true,purpose,reason}};
    },
  }];
  return{tools,guardResult(result:RuntimeExecutionResult):RuntimeExecutionResult {
    return blocked&&result.terminal==='completed'?{...result,terminal:'failed',reason:'required_input_blocked',exitCode:1}:result;
  }};
}
