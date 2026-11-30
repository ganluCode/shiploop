import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStorageSession } from '../../../packages/core/src/adapters/sqlite/session.js';
import { INTEGRATION_REVERIFICATION_MIGRATION_SQL } from '../../../packages/core/src/adapters/sqlite/integration-reverification-migration.js';
import { createSqliteIntegrationReverificationStore } from '../../../packages/core/src/adapters/sqlite/integration-reverification-store.js';
import type { IntegrationVerificationExecutionResult } from '../../../packages/core/src/ports/integration-verification.js';

describe('integration reverification storage', () => {
  const sessions: ReturnType<typeof openSqliteStorageSession>[] = [];
  const directories: string[] = [];
  afterEach(() => { for (const session of sessions.splice(0)) session.close(); for (const directory of directories.splice(0)) rmSync(directory, { recursive:true, force:true }); });
  function setup(status = 'failed') {
    const directory = mkdtempSync(join(tmpdir(), 'integration-reverification-')); directories.push(directory);
    const session = openSqliteStorageSession({ path: join(directory, 'test.sqlite') }); sessions.push(session);
    session.database.exec(`CREATE TABLE integration_execution_claims (project_id TEXT, operation_id TEXT, run_id TEXT, owner_id TEXT, owner_version INTEGER, verification_result TEXT, verification_started INTEGER DEFAULT 1, reason TEXT, PRIMARY KEY(project_id,operation_id));
      CREATE TABLE git_operations (id TEXT, project_id TEXT, status TEXT);
      INSERT INTO integration_execution_claims(project_id,operation_id,run_id,owner_id,owner_version,verification_result) VALUES ('project','op','run','owner',1,'{"status":"failed"}');
      INSERT INTO git_operations VALUES ('op','project','${status}');`);
    session.database.exec(INTEGRATION_REVERIFICATION_MIGRATION_SQL);
    const store = createSqliteIntegrationReverificationStore(session);
    const input = { projectId:'project', attemptId:'command', operationId:'op', runId:'run', head:'a'.repeat(40), tree:'b'.repeat(40),
      inputDigest:'c'.repeat(64), policyDigest:'d'.repeat(64), sourcePlanRevision:2, ownerId:'owner', ownerVersion:1, startedAt:123 };
    const result = { status:'passed', stopped:true, commitSha:input.head, treeSha:input.tree, targetBase:'e'.repeat(40), inputDigest:input.inputDigest,
      verificationPlan:{id:'plan',digest:'f'.repeat(64)}, verificationResult:{id:'result',digest:'1'.repeat(64)} } as IntegrationVerificationExecutionResult;
    const tx = <T>(fn: () => T) => session.transactWrite('test', fn);
    return { session, store, input, result, tx };
  }
  it('retains failed source and replays only identical inputs and results', () => {
    const {session,store,input,result,tx} = setup();
    expect(tx(() => store.createInTransaction(input)).result).toBeNull();
    expect(tx(() => store.createInTransaction(input)).attemptId).toBe('command');
    expect(() => tx(() => store.createInTransaction({...input, policyDigest:'e'.repeat(64)}))).toThrow('attempt_identity_conflict');
    expect(() => tx(() => store.createInTransaction({...input, attemptId:'second'}))).toThrow('attempt_active');
    expect(() => tx(() => store.settleInTransaction('project','command',{...result,stopped:false}))).toThrow('verification_stop_unconfirmed');
    expect(tx(() => store.settleInTransaction('project','command',result)).result).toEqual(result);
    expect(tx(() => store.settleInTransaction('project','command',result)).result).toEqual(result);
    expect(() => tx(() => store.settleInTransaction('project','command',{...result,status:'failed'}))).toThrow('result_conflict');
    expect(tx(() => store.createInTransaction({...input,attemptId:'second'})).result).toBeNull();
    expect(session.database.prepare('SELECT verification_result FROM integration_execution_claims').get()).toEqual({verification_result:'{"status":"failed"}'});
    expect(() => session.database.prepare('DELETE FROM integration_reverification_attempts').run()).toThrow();
    expect(() => session.database.prepare("UPDATE integration_reverification_attempts SET result=NULL WHERE attempt_id='command'").run()).toThrow();
  });
  it('requires a failed original operation and an existing transaction', () => {
    const {store,input,tx} = setup('pending');
    expect(() => store.createInTransaction(input)).toThrow('requires a transaction');
    expect(() => tx(() => store.createInTransaction(input))).toThrow('source_not_failed_or_identity_changed');
    expect(store.read('project','command')).toBeNull();
  });
  it('rolls settlement back with the enclosing transaction', () => {
    const {store,input,result,tx} = setup();
    tx(() => store.createInTransaction(input));
    expect(() => tx(() => { store.settleInTransaction('project','command',result); throw new Error('rollback'); })).toThrow('rollback');
    expect(store.read('project','command')?.result).toBeNull();
  });
});
