import { createHash } from 'node:crypto';
import { expect,it } from 'vitest';
import { captureRequiredInputs, createRequiredInputTools } from '../../../packages/host/src/runtime/production-required-inputs.ts';
const content=Buffer.from('approved requirements');
const ref={projectId:'p',artifactId:'a',purpose:'requirements',version:1,contentHash:createHash('sha256').update(content).digest('hex'),
  sizeBytes:content.length,locator:'inputs/a',mediaType:'text/plain',kind:'input',origin:{kind:'artifact' as const}};
it('transfers only bound required inputs and exposes verified content without filesystem locators',async()=>{
  const bodies=await captureRequiredInputs({list:()=>[ref],read:async()=>({...ref,content})},[ref],'p');
  expect(bodies).toHaveLength(1);
  const access=createRequiredInputTools({refs:[ref],read:async()=>content.toString(),locale:'zh-CN'});
  const result=await access.tools[0]!.execute('read',{purpose:'requirements'});
  expect(JSON.stringify(result)).toContain('approved requirements');
  expect(JSON.stringify(result)).toContain(ref.contentHash);
  // Pi sends content to the model; details are renderer-only metadata.
  const visible=(result as {content:{type:string;text?:string}[]}).content.filter(item=>item.type==='text').map(item=>item.text).join('\n');
  expect(visible).toContain(JSON.stringify({purpose:ref.purpose,artifactId:ref.artifactId,sha256:ref.contentHash,sizeBytes:ref.sizeBytes,verified:true}));
  expect(visible).toContain(content.toString());
  expect(visible).not.toContain(ref.locator);
  await expect(access.tools[0]!.execute('cross',{purpose:'other'})).rejects.toThrow('required_input_not_bound');
  await expect(captureRequiredInputs({list:()=>[],read:async()=>{throw Error('must not read');}},[ref],'p')).rejects.toThrow();
  await expect(captureRequiredInputs({list:()=>[ref],read:async()=>({...ref,content:Buffer.from('bad')})},[ref],'p')).rejects.toThrow();
});
it('requires explicit structured blocker reporting and prevents a completed result from reaching verification',async()=>{
  const access=createRequiredInputTools({refs:[ref],read:async()=>content.toString(),locale:'zh-CN'});
  const result={schemaVersion:1,terminal:'completed',reason:null,exitCode:0,signal:null,durationMs:1,usage:null,lastEventSequence:0} as const;
  expect(access.guardResult(result)).toBe(result);
  await access.tools[1]!.execute('block',{purpose:'requirements',reason:'unreadable'});
  expect(access.guardResult(result)).toMatchObject({terminal:'failed',reason:'required_input_blocked',exitCode:1});
  const unmapped=createRequiredInputTools({refs:[],read:async()=>{throw Error('must not read');},locale:'zh-CN'});
  await unmapped.tools[1]!.execute('unmapped',{purpose:'requirements',reason:'unmapped'});
  expect(unmapped.guardResult(result)).toMatchObject({terminal:'failed',reason:'required_input_blocked',exitCode:1});
});
