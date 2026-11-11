import { expect, it } from 'vitest';
import { openDeliveryVertical } from '../../helpers/p03-8/delivery-vertical.ts';
import { createSqliteWorkStartupRecoveryStore } from '../../../packages/core/src/adapters/sqlite/work-startup-recovery.ts';
import { readCurrentWorkspaceWriter } from '../../../packages/core/src/adapters/sqlite/workspace-writer.ts';
import { createHash, randomUUID } from 'node:crypto';
import { createTerminalWorkspaceRecovery } from '../../../packages/core/src/adapters/sqlite/terminal-workspace-recovery.ts';
import { createArtifactVerifier } from '../../../packages/core/src/application/artifact-verify.ts';
import { createWorkspaceInspector } from '../../../packages/core/src/adapters/fs/workspace-inspector.ts';
import { BINDING_NOW } from '../../helpers/p03-6/input-binding-fixture.ts';

it('uses the latest workspace writer rather than its immutable original preparer for terminal startup settlement', async () => {
  const f = await openDeliveryVertical({ reserveFinalResources: false });
  try {
    const { projectId, featureId } = f.fixture;
    const workspace = f.db.prepare('SELECT * FROM managed_workspaces WHERE feature_id=?').get(featureId) as { id: string; attempt_id: string; status: string };
    const writer = readCurrentWorkspaceWriter(f.fixture.session, projectId, workspace.id)!;
    expect(workspace.attempt_id).not.toBe(writer.attempt_id);
    const beforeTasks = f.db.prepare('SELECT * FROM tasks ORDER BY id').all();
    const beforeAttempts = f.db.prepare('SELECT * FROM attempts ORDER BY id').all();
    const result = createSqliteWorkStartupRecoveryStore(f.fixture.session, { nowUtcMs: () => BINDING_NOW }).fence();
    expect(result.targets, JSON.stringify({ claims: f.db.prepare('SELECT * FROM run_dispatch_claims').all(),
      workspaces: f.db.prepare('SELECT * FROM managed_workspaces').all() })).toEqual([]);
    expect(result.dispatchBlocked).toBe(false);
    expect(f.db.prepare('SELECT status,attempt_id FROM managed_workspaces WHERE id=?').get(workspace.id))
      .toEqual({ status: workspace.status, attempt_id: workspace.attempt_id });
    expect(f.db.prepare('SELECT * FROM tasks ORDER BY id').all()).toEqual(beforeTasks);
    expect(f.db.prepare('SELECT * FROM attempts ORDER BY id').all()).toEqual(beforeAttempts);
  } finally { await f.close(); }
}, 90000);

it('recovers only an unchanged stopped terminal workspace through retention, preserving passed Tasks and budgets', async () => {
  const f = await openDeliveryVertical({ reserveFinalResources: false });
  try {
    const { projectId, featureId, runId } = f.fixture;
    f.db.prepare("UPDATE runs SET status='cancelled' WHERE id=?").run(runId);
    f.db.prepare("UPDATE managed_workspaces SET status='quarantined' WHERE feature_id=?").run(featureId);
    const workspace = f.db.prepare('SELECT id FROM managed_workspaces WHERE feature_id=?').get(featureId) as { id: string };
    const writer = readCurrentWorkspaceWriter(f.fixture.session, projectId, workspace.id)!;
    const batch = f.db.prepare('SELECT id FROM verification_batches WHERE attempt_id=? LIMIT 1').get(writer.attempt_id) as { id: string };
    f.db.prepare('INSERT INTO verification_processes(batch_id,check_key,process_identity) VALUES (?,?,?)')
      .run(batch.id, 'recovery-probe', JSON.stringify({ launchId: randomUUID(), pid: 4242, processGroupId: 4242, startTime: 'test-identity' }));
    const tasks = f.db.prepare('SELECT * FROM tasks ORDER BY id').all();
    const budgets = f.db.prepare('SELECT budget_snapshot,runs_created,attempts_created,runtime_starts FROM execution_batches').all();
    const attempts = f.db.prepare('SELECT id,status,code_ref,execution_version FROM attempts ORDER BY id').all();
    const workKey = (f.db.prepare('SELECT work_key FROM runs WHERE id=?').get(runId) as { work_key: string }).work_key;
    const request = { projectId, featureId, historicalRunId: runId, workKey };
    let stopped = false, drift = false;
    const inspector = createWorkspaceInspector({ authorizedRoots: [f.fixture.box.root],
      confirmProcessIdentity: async identity => ({ launchId: identity.launchId }) });
    const recover = createTerminalWorkspaceRecovery({ session: f.fixture.session, resources: f.core.workResources,
      artifacts: createArtifactVerifier({ artifacts: f.core.artifactStore, files: f.core.artifactFileStore, limits: { maxReadBytes: 16000000 } }),
      processes: { recoverStop: async () => ({ confirmed: stopped }) },
      inspectorFor: async () => ({ inspect: async baseline => {
        const result = await inspector.inspect(baseline);
        if (drift) { drift = false; f.db.prepare('UPDATE managed_workspaces SET revision=revision+1 WHERE id=?').run(workspace.id); }
        return result;
      } }), retain: input => f.core.workspaceRetention.retain(input),
      publishEvidence: async (p, id, value) => {
        const content = Buffer.from(JSON.stringify(value));
        return (await f.fixture.publisher.publishArtifact({ projectId: p, kind: 'workspace_evidence', mediaType: 'application/json',
          expectedHash: createHash('sha256').update(content).digest('hex'), locator: `terminal/${id}.json`, content: [content] })).artifact.id;
      }, nowUtcMs: () => BINDING_NOW,
    });
    expect(await recover({ ...request, workKey: 'different' })).toBe(false);
    f.db.prepare("UPDATE attempts SET status='executing' WHERE id=?").run(writer.attempt_id);
    expect(await recover(request)).toBe(false);
    f.db.prepare("UPDATE attempts SET status='succeeded' WHERE id=?").run(writer.attempt_id);
    expect(await recover(request)).toBe(false);
    stopped = true; drift = true;
    await expect(recover(request)).rejects.toThrow('terminal_workspace_recovery_changed');
    expect(await recover(request)).toBe(true);
    expect(await recover(request)).toBe(false);
    expect(f.db.prepare('SELECT status FROM managed_workspaces WHERE id=?').get(workspace.id)).toEqual({ status: 'retained' });
    expect(f.db.prepare('SELECT * FROM tasks ORDER BY id').all()).toEqual(tasks);
    expect(f.db.prepare('SELECT id,status,code_ref,execution_version FROM attempts ORDER BY id').all()).toEqual(attempts);
    expect(f.db.prepare('SELECT budget_snapshot,runs_created,attempts_created,runtime_starts FROM execution_batches').all()).toEqual(budgets);
  } finally { await f.close(); }
}, 90000);
