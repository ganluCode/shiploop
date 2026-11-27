import { afterEach, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempSandbox } from '../../helpers/temp-sandbox.ts';
import { createWorkspaceOutputArchiver } from '../../../packages/core/src/adapters/fs/workspace-output-archive.ts';

const boxes:ReturnType<typeof createTempSandbox>[]=[];
afterEach(()=>{for(const box of boxes.splice(0))box.cleanup();});
function fixture(){
  const box=createTempSandbox();boxes.push(box);const root=realpathSync(box.path);
  const projectId='project-a',featureId='feature-a',headCommit='a'.repeat(40);
  const workspacePath=join(root,'projects',projectId,'worktrees',featureId);
  const release=join(workspacePath,'release');mkdirSync(release,{recursive:true});
  writeFileSync(join(release,'installer.zip'),'installer');
  symlinkSync('installer.zip',join(release,'Current'));
  const input={projectId,featureId,headCommit,workspacePath};
  const archiver=createWorkspaceOutputArchiver({dataRoot:root});
  return{root,release,input,archiver};
}
it('moves installer output once without copying or following framework links',async()=>{
  const f=fixture();let checked=0;
  const result=await f.archiver.preserve(f.input,()=>{checked++;});
  expect(checked).toBeGreaterThan(0);expect(result).not.toBeNull();
  const archived=join(f.root,result!.relativePath);
  expect(readFileSync(join(archived,'installer.zip'),'utf8')).toBe('installer');
  expect(readlinkSync(join(archived,'Current'))).toBe('installer.zip');
  expect(existsSync(f.release)).toBe(false);
  expect(await f.archiver.preserve(f.input,()=>{})).toEqual(result);
});
it('does not move output when the execution gate has changed',async()=>{
  const f=fixture();await expect(f.archiver.preserve(f.input,()=>{throw Error('occupancy_active');})).rejects.toThrow('occupancy_active');
  expect(readFileSync(join(f.release,'installer.zip'),'utf8')).toBe('installer');
});
it('never overwrites previously preserved output for the same commit',async()=>{
  const f=fixture();await f.archiver.preserve(f.input,()=>{});
  mkdirSync(f.release);writeFileSync(join(f.release,'installer.zip'),'new output');
  await expect(f.archiver.preserve(f.input,()=>{})).rejects.toThrow('output_archive_exists');
  expect(readFileSync(join(f.release,'installer.zip'),'utf8')).toBe('new output');
});
it('rejects a workspace outside its managed project path',async()=>{
  const f=fixture();await expect(f.archiver.preserve({...f.input,workspacePath:f.root},()=>{})).rejects.toThrow('output_archive_path_invalid');
  expect(existsSync(f.release)).toBe(true);
});
it('rejects an archive ancestor symlink without touching its target',async()=>{
  const f=fixture();const elsewhere=join(f.root,'elsewhere');mkdirSync(elsewhere);
  symlinkSync(elsewhere,join(f.root,'projects',f.input.projectId,'release-outputs'));
  await expect(f.archiver.preserve(f.input,()=>{})).rejects.toThrow('output_archive_path_invalid');
  expect(existsSync(f.release)).toBe(true);
});
