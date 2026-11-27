import { lstat, mkdir, realpath, rename } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

/** Preserve installers by same-volume rename, never a recursive copy. */
export function createWorkspaceOutputArchiver(options:{dataRoot:string}) {
  return {async preserve(input:{projectId:string;featureId:string;headCommit:string;workspacePath:string},
    assertCurrent:()=>void):Promise<{relativePath:string}|null>{
    const invalid=():never=>{throw new Error('output_archive_path_invalid');};
    if(!/^[a-zA-Z0-9_-]+$/.test(input.projectId)||!/^[a-zA-Z0-9_-]+$/.test(input.featureId)
      || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.headCommit))invalid();
    const root=await realpath(options.dataRoot);
    const workspace=join(root,'projects',input.projectId,'worktrees',input.featureId);
    if(input.workspacePath!==workspace || await realpath(workspace)!==workspace)invalid();
    const target=join(root,'projects',input.projectId,'release-outputs',input.featureId,input.headCommit);
    async function stat(path:string){try{return await lstat(path);}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return null;throw e;}}
    let current=root;
    for(const part of relative(root,target).split(sep).slice(0,-1)){
      current=join(current,part);let s=await stat(current);
      if(s&&(s.isSymbolicLink()||!s.isDirectory()||await realpath(current)!==current))invalid();
      if(!s){assertCurrent();await mkdir(current);s=await lstat(current);}
      if(!s.isDirectory()||s.isSymbolicLink())invalid();
    }
    const source=join(workspace,'release'),src=await stat(source),dst=await stat(target);
    if(dst&&(dst.isSymbolicLink()||!dst.isDirectory()))invalid();
    if(!src)return dst?{relativePath:relative(root,target)}:null;
    if(src.isSymbolicLink()||!src.isDirectory()||await realpath(source)!==source)invalid();
    if(dst)throw new Error('output_archive_exists');
    assertCurrent();
    const check=await lstat(source);
    if(check.dev!==src.dev||check.ino!==src.ino||await realpath(workspace)!==workspace)invalid();
    await rename(source,target);
    const moved=await lstat(target);
    if(moved.dev!==src.dev||moved.ino!==src.ino)throw new Error('output_archive_unconfirmed');
    return {relativePath:relative(root,target)};
  }};
}
