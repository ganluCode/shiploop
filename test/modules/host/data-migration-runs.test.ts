import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import {
  assertQuiet,
  pauseRuns,
  resumeRuns,
  reconcilePause,
} from '../../../packages/host/src/runtime/migration-runs.js';

const client = vi.hoisted(() => ({ pauseExecution: vi.fn(), resumeExecution: vi.fn(), close: vi.fn() }));
vi.mock('../../../packages/host/src/client/index.js', () => ({ connectToHost: async () => client }));

it('only resumes migration pauses using current revisions and preserves rejected runs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'migration-runs-'));
  const db = new DatabaseSync(join(root, 'core.sqlite'));
  try {
    db.exec(`CREATE TABLE runs(id TEXT,project_id TEXT,status TEXT,revision INTEGER,reason TEXT);
      CREATE TABLE attempts(status TEXT);
      CREATE TABLE workspace_leases(state TEXT);
      CREATE TABLE run_dispatch_claims(state TEXT);
      INSERT INTO runs VALUES ('old','p','paused',1,'user_pause'),('active','p','running',3,NULL);`);
    expect(() => assertQuiet(root)).toThrow('execution_not_settled');
    const paused: string[] = [];
    db.exec(`CREATE TABLE command_receipts(project_id,command_id,operation,status);
      INSERT INTO command_receipts VALUES ('p','confirmed','execution.pause','completed')`);
    const recovered: string[] = [];
    reconcilePause(root, recovered, { projectId: 'p', id: 'old', commandId: 'other' });
    reconcilePause(root, recovered, { projectId: 'p', id: 'active', commandId: 'confirmed' });
    expect(recovered).toEqual(['active']);
    client.pauseExecution.mockImplementationOnce(() => {
      db.exec("UPDATE runs SET status='paused', reason='user_pause', revision=5 WHERE id='active'");
      return { status: 'completed' };
    });
    await pauseRuns(root, paused, () => {});
    expect(paused).toEqual(['active']);
    assertQuiet(root);
    db.exec("INSERT INTO workspace_leases VALUES ('quarantined')");
    expect(() => assertQuiet(root)).toThrow('execution_not_settled');
    client.resumeExecution
      .mockResolvedValueOnce({ status: 'rejected' })
      .mockResolvedValueOnce({ status: 'completed' });
    await resumeRuns(root, paused, () => {});
    expect(paused).toEqual(['active']);
    expect(client.resumeExecution).toHaveBeenCalledWith({
      projectId: 'p',
      runId: 'active',
      expectedRevision: 5,
    });
    await resumeRuns(root, paused, () => {});
    expect(paused).toEqual([]);
  } finally {
    db.close();
    rmSync(root, { recursive: true });
  }
});
