import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { readUncreatedWorkspaceProof } from '../../../packages/core/src/adapters/sqlite/uncreated-workspace.ts';
import type { SqliteStorageSession } from '../../../packages/core/src/adapters/sqlite/session.ts';

it.each(['none', 'settled-integration', 'pending-integration', 'failed-integration', 'task-write', 'missing-receipt', 'target-workspace'])(
  'uncreated proof distinguishes stopped dependency integration from target writers: %s', mode => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE managed_workspaces(project_id,id,feature_id,run_id,attempt_id,status,head_commit,code_digest,canonical_path);
        CREATE TABLE workspace_operations(project_id,workspace_id,id,kind,status,attempt_id,result_json);
        CREATE TABLE runs(project_id,id,feature_id,purpose);
        CREATE TABLE attempts(project_id,id,feature_id,run_id,status,execution_stage,invocation_id,session_id,started_at,ended_at);
        CREATE TABLE runtime_start_reservations(project_id,run_id);
        CREATE TABLE sessions(project_id,attempt_id);
        CREATE TABLE workspace_leases(project_id,owner_id);
        CREATE TABLE git_operations(project_id,feature_id,operation_type,attempt_id,status,settled_at,receipt,worktree_path);
        CREATE TABLE attempt_notifications(id,attempt_id,receipt);
        CREATE TABLE command_receipts(project_id,principal_id,command_id,result_json);
        INSERT INTO managed_workspaces VALUES('p','w','f','r','a','retained',NULL,NULL,'/target');
        INSERT INTO workspace_operations VALUES('p','w','o','prepare','failed','a','{}');
        INSERT INTO runs VALUES('p','r','f','execute');
        INSERT INTO attempts VALUES('p','a','f','r','failed','preflight',NULL,NULL,NULL,100);
        INSERT INTO attempt_notifications VALUES('n','a','{"disposition":"applied","stopConfirmed":true,"runtimeCompleted":false,"resultSaved":true}');
      `);
      if (mode !== 'none') db.prepare('INSERT INTO git_operations VALUES(?,?,?,?,?,?,?,?)').run(
        'p', 'f', mode === 'task-write' ? 'task_commit' : 'integration', mode === 'task-write' ? 'a' : null,
        mode === 'pending-integration' ? 'pending' : mode === 'failed-integration' ? 'failed' : 'succeeded',
        mode === 'pending-integration' ? null : 100, mode === 'missing-receipt' ? null : '{}',
        mode === 'target-workspace' ? '/target' : '/integration');
      const proof = readUncreatedWorkspaceProof({ database: db } as unknown as SqliteStorageSession, 'p', 'w');
      if (['none', 'settled-integration'].includes(mode)) expect(proof).toMatch(/^[a-f0-9]{64}$/);
      else expect(proof).toBeNull();
    } finally { db.close(); }
  });
