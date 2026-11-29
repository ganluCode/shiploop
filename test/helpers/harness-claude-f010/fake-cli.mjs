// Deterministic synthetic Claude protocol. Runs only against the caller-owned Phase sandbox.
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { request } from 'node:http';
const manifest = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const input=[]; for await(const chunk of process.stdin) { input.push(chunk); if(Buffer.concat(input).length>65536)throw Error('input_overflow'); }
const prompt=Buffer.concat(input), rules=readFileSync(manifest.projectRulesPath);
if(!prompt.equals(readFileSync(manifest.promptPath))||process.cwd()!==manifest.cwd)throw Error('input_or_cwd_drift');
const sha=b=>createHash('sha256').update(b).digest('hex');
if(process.env.PATH!=='/usr/bin:/bin')throw Error('path_drift');
const actualEnvironment=Object.fromEntries(Object.entries(process.env));
if(Object.keys(actualEnvironment).sort().join()!==Object.keys(manifest.environment).sort().join()||Object.entries(manifest.environment).some(([k,v])=>process.env[k]!==v))throw Error('environment_drift:'+Object.keys(actualEnvironment).sort().join(',')+':encoding='+process.env.__CF_USER_TEXT_ENCODING);
const send=v=>process.stdout.write(JSON.stringify(v)+'\n');
async function hook(action,index){return new Promise((resolve,reject)=>{const q=request({host:'127.0.0.1',port:manifest.hookPort,path:'/',method:'POST',headers:{Authorization:`Bearer ${manifest.hookToken}`}},r=>{let body='';r.on('data',c=>{body+=c;if(body.length>65536)q.destroy(Error('hook_overflow'));});r.on('end',()=>{try{resolve(JSON.parse(body).hookSpecificOutput.permissionDecision);}catch(e){reject(e);}});});q.on('error',reject);q.setTimeout(5000,()=>q.destroy(Error('hook_timeout')));q.end(JSON.stringify({hook_event_name:'PreToolUse',tool_name:'Bash',tool_use_id:`call-${index}`,session_id:manifest.nativeSessionId,cwd:process.cwd(),transcript_path:'unused',tool_input:{command:action.command}}));});}
send({type:'system',subtype:'init',session_id:manifest.nativeSessionId});
const decisions=[];
for(const [index,action]of manifest.commands.entries()){
 const decision=await hook(action,index);decisions.push({id:index,decision});
 send({type:'permission',session_id:manifest.nativeSessionId,decision});
 if(decision==='allow'){
  send({type:'assistant',session_id:manifest.nativeSessionId,message:{id:`msg-${index}`,content:[{type:'tool_use',id:`tool-${index}`,name:'Bash',input:{command:action.command}}]}});
  const output=execFileSync(action.argv[0],action.argv.slice(1),{cwd:process.cwd(),env:{PATH:'/usr/bin:/bin'},timeout:5000,maxBuffer:65536,encoding:'utf8'});
  send({type:'user',session_id:manifest.nativeSessionId,message:{content:[{type:'tool_result',tool_use_id:`tool-${index}`,content:output,is_error:false}]}});
 }
}
writeFileSync(manifest.factsPath,JSON.stringify({cwd:process.cwd(),environment:actualEnvironment,promptHash:sha(prompt),rulesHash:sha(rules),decisions}),{mode:0o600});
send({type:'assistant',session_id:manifest.nativeSessionId,message:{id:'final-msg',content:[{type:'text',text:manifest.secret}]}});
send({type:'result',subtype:'success',session_id:manifest.nativeSessionId,result:'synthetic-completion',duration_ms:1});
