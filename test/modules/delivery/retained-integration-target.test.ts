import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { readRetainedIntegrationTarget } from '../../../packages/core/src/adapters/sqlite/retained-integration-target.ts';
import { stableStringify } from '../../../packages/core/src/ports/feature-plan.ts';
import type { SqliteStorageSession } from '../../../packages/core/src/adapters/sqlite/session.ts';

it('retains the original target across replacement authorization only for the same plan, repository and DAG',()=>{
  const db=new Database(':memory:');
  db.exec("CREATE TABLE repository_bindings(id TEXT,binding_revision INTEGER,project_id TEXT,repo_identity TEXT); INSERT INTO repository_bindings VALUES('binding',1,'p','repo')");
  db.exec('CREATE TABLE runs(id TEXT,project_id TEXT,feature_id TEXT,batch_id TEXT,purpose TEXT,status TEXT,input_snapshot TEXT,created_at INTEGER); CREATE TABLE execution_batches(id TEXT,phase_id TEXT)');
  const dependencies=[{id:'edge',projectId:'p',phaseId:'phase',featureId:'f',dependsOnId:'parent',codeBaselineRef:null,revision:1}];
  const material={schemaVersion:1,repositoryBindingId:'binding',repositoryBindingRevision:1,repoIdentity:'repo',targetBaseline:'a'.repeat(40),
    dependencies:[{featureId:'f',dependsOnId:'parent',revision:1}]};
  const snapshot={planDigest:'plan',integrationAuthorization:{...material,authorizationDigest:createHash('sha256').update(stableStringify(material)).digest('hex')}};
  db.prepare('INSERT INTO execution_batches VALUES(?,?)').run('batch','phase');
  db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?,?,?)').run('run','p','f','batch','execute','cancelled',JSON.stringify(snapshot),1);
  const session={database:db} as unknown as SqliteStorageSession;
  const input={projectId:'p',phaseId:'phase',featureId:'f',planDigest:'plan',repositoryBindingId:'binding',bindingRevision:1,repoIdentity:'repo',dependencies};
  try{
    expect(readRetainedIntegrationTarget(session,input)).toBe('a'.repeat(40));
    expect(readRetainedIntegrationTarget(session,{...input,planDigest:'new-plan'})).toBeNull();
    expect(readRetainedIntegrationTarget(session,{...input,projectId:'other'})).toBeNull();
    db.exec('UPDATE repository_bindings SET binding_revision=2');
    expect(readRetainedIntegrationTarget(session,input)).toBeNull();
    db.exec('UPDATE repository_bindings SET binding_revision=1');
    expect(readRetainedIntegrationTarget(session,{...input,dependencies:[]})).toBeNull();
    db.prepare('UPDATE runs SET input_snapshot=?').run(JSON.stringify({...snapshot,integrationAuthorization:{...snapshot.integrationAuthorization,targetBaseline:'b'.repeat(40)}}));
    expect(()=>readRetainedIntegrationTarget(session,input)).toThrow('Invalid retained authorization');
  }finally{db.close();}
});
