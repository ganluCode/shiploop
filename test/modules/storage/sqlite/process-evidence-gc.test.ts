import { it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync, existsSync, rmSync, symlinkSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectProcessEvidence, processOnly } from '../../../../scripts/cleanup-process-evidence.mjs';

function fixture() {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'process-gc-'))),project=randomUUID(),operationId=randomUUID();
  const db=new Database(join(root,'core.sqlite'));
  db.exec(`CREATE TABLE artifacts(id TEXT PRIMARY KEY,project_id TEXT,revision INTEGER,kind TEXT,status TEXT,
    updated_at INTEGER,storage_locator TEXT,content_hash TEXT,size_bytes INTEGER);
    CREATE TABLE refs(id TEXT PRIMARY KEY,payload_json TEXT,artifact_id TEXT REFERENCES artifacts(id));`);
  const add=(body:unknown,kind='workspace_evidence',age=2)=>{
    const id=randomUUID(),text=JSON.stringify(body),path=join(root,'projects',project,'artifacts',id);
    mkdirSync(path,{recursive:true});writeFileSync(join(path,'content'),text);
    db.prepare('INSERT INTO artifacts VALUES(?,?,1,?,?,?, ?,?,?)').run(id,project,kind,'ready',Date.now()-age*86400000,
      `evidence/${(body as any).processIdentity?.launchId??randomUUID()}.json`,createHash('sha256').update(text).digest('hex'),Buffer.byteLength(text));
    return {id,path};
  };
  const leaf=()=>({schemaVersion:1,processIdentity:{launchId:randomUUID(),pid:987654,processGroupId:987654,startTime:'old'}});
  const run=(apply=true)=>collectProcessEvidence({root,operationId,apply,report:()=>{}});
  return {root,project,operationId,db,add,leaf,run,cleanup(){db.close();rmSync(root,{recursive:true,force:true});}};
}

it('previews without deletion, then removes only old unreferenced process evidence',async()=>{
  const f=fixture();try{
    const old=f.add(f.leaf()),recent=f.add(f.leaf(),'workspace_evidence',0),other=f.add({schemaVersion:1,evidenceRefs:[]});
    expect((await f.run(false)).candidates).toBe(1);expect(existsSync(join(old.path,'content'))).toBe(true);
    expect((await f.run()).deleted).toBe(1);
    expect(f.db.prepare('SELECT count(*) AS n FROM artifacts').get()).toEqual({n:2});
    expect(existsSync(join(recent.path,'content'))).toBe(true);expect(existsSync(join(other.path,'content'))).toBe(true);
    expect((await f.run()).deleted).toBe(1);
  }finally{f.cleanup();}
});
it('protects direct SQL, escaped JSON and logical launch identity references',async()=>{
  const f=fixture();try{
    const a=f.add(f.leaf()),body=f.leaf(),b=f.add(body),c=f.add(f.leaf());
    f.db.prepare('INSERT INTO refs VALUES(?,?,?)').run(randomUUID(),null,a.id);
    f.db.prepare('INSERT INTO refs VALUES(?,?,NULL)').run(randomUUID(),JSON.stringify({launch:body.processIdentity.launchId}));
    f.add({ref:c.id.replaceAll('-','\u002d')},'message');
    // A real JSON unicode escape, rather than literal backslash text.
    f.db.prepare('INSERT INTO refs VALUES(?,?,NULL)').run(randomUUID(),JSON.stringify({ref:c.id}).replaceAll('-','\\u002d'));
    expect((await f.run()).deleted).toBe(0);
  }finally{f.cleanup();}
});
it('blocks all deletion on missing or tampered evidence',async()=>{
  const f=fixture();try{
    const a=f.add(f.leaf()),b=f.add(f.leaf());writeFileSync(join(b.path,'content'),'tampered');
    await expect(f.run()).rejects.toThrow('reference_proof_incomplete');expect(existsSync(join(a.path,'content'))).toBe(true);
  }finally{f.cleanup();}
});
it('rejects symlink evidence and live execution',async()=>{
  const f=fixture();try{
    const a=f.add(f.leaf()),file=join(a.path,'content');renameSync(file,file+'.saved');symlinkSync(file+'.saved',file);
    await expect(f.run()).rejects.toThrow('reference_proof_incomplete');
    f.db.exec("CREATE TABLE runs(status TEXT);INSERT INTO runs VALUES('running');");
    await expect(f.run()).rejects.toThrow('active_runs');
  }finally{f.cleanup();}
});
it('retains process evidence when its PID or group is still present',async()=>{
  const f=fixture();try{
    const body=f.leaf();f.add(body);
    const result=await collectProcessEvidence({root:f.root,operationId:f.operationId,apply:true,
      livePids:new Set([body.processIdentity.pid]),report:()=>{}});
    expect(result.deleted).toBe(0);
    expect(processOnly({...body,refs:[]})).toBe(false);
  }finally{f.cleanup();}
});
it('preserves a never-published failed artifact without treating it as a missing published body',async()=>{
  const f=fixture();try{
    f.add(f.leaf());f.db.prepare('INSERT INTO artifacts VALUES(?,?,1,?,?,?, ?,NULL,NULL)').run(randomUUID(),f.project,'error','failed',Date.now(),'failed/input.json');
    expect((await f.run()).deleted).toBe(1);
    expect(f.db.prepare('SELECT status FROM artifacts').get()).toEqual({status:'failed'});
  }finally{f.cleanup();}
});

it('restores quarantined files after a rejected production transaction',async()=>{
  const f=fixture();try{
    const a=f.add(f.leaf());f.db.exec("CREATE TRIGGER refuse_gc BEFORE DELETE ON artifacts BEGIN SELECT RAISE(ABORT,'test_refused'); END;");
    await expect(f.run()).rejects.toThrow('test_refused');
    expect(existsSync(join(a.path,'content'))).toBe(true);
    expect(f.db.prepare('SELECT count(*) AS n FROM artifacts').get()).toEqual({n:1});
    f.db.exec('DROP TRIGGER refuse_gc');expect((await f.run()).deleted).toBe(1);
  }finally{f.cleanup();}
});
it('recovers interruption before and after the metadata commit',async()=>{
  const f=fixture();try{
    const a=f.add(f.leaf());await f.run(false);
    const work=join(f.root,'maintenance','process-evidence-gc',f.operationId);
    const plan=new Database(join(work,'plan.sqlite'));
    plan.prepare("UPDATE candidates SET state='staged' WHERE id=?").run(a.id);plan.close();
    renameSync(join(a.path,'content'),join(work,a.id+'.content'));
    // Preview restores a staged file when metadata still exists.
    await f.run(false);expect(existsSync(join(a.path,'content'))).toBe(true);
    const plan2=new Database(join(work,'plan.sqlite'));
    plan2.prepare("UPDATE candidates SET state='staged' WHERE id=?").run(a.id);plan2.close();
    renameSync(join(a.path,'content'),join(work,a.id+'.content'));f.db.prepare('DELETE FROM artifacts WHERE id=?').run(a.id);
    await f.run();expect(existsSync(join(work,a.id+'.content'))).toBe(false);
  }finally{f.cleanup();}
});
it('preserves the attachment guard semantics and restores the original trigger',async()=>{
  const f=fixture();try{
    const a=f.add(f.leaf()),b=f.add(f.leaf());
    f.db.exec(`CREATE TABLE session_messages(id TEXT PRIMARY KEY,attachment_refs TEXT NOT NULL);
      CREATE TRIGGER recording_attachment_delete_guard BEFORE DELETE ON artifacts
      WHEN EXISTS (SELECT 1 FROM session_messages m, json_each(m.attachment_refs) a
        WHERE json_extract(a.value, '$.artifactId') = OLD.id)
      BEGIN SELECT RAISE(ABORT, 'recording attachment artifact is referenced'); END;`);
    const original=(f.db.prepare("SELECT sql FROM sqlite_master WHERE name='recording_attachment_delete_guard'").get() as any).sql;
    f.db.prepare('INSERT INTO session_messages VALUES(?,?)').run(randomUUID(),JSON.stringify([{artifactId:a.id}]));
    expect((await f.run()).deleted).toBe(1);expect(existsSync(join(a.path,'content'))).toBe(true);
    expect(existsSync(join(b.path,'content'))).toBe(false);
    expect((f.db.prepare("SELECT sql FROM sqlite_master WHERE name='recording_attachment_delete_guard'").get() as any).sql).toBe(original);
    expect(f.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'maintenance_gc_%'").all()).toEqual([]);
  }finally{f.cleanup();}
});
