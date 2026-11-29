/** Phase-only real process/Host assets. Not part of the Task scoped check. */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { beforeAll, describe, expect, it } from 'vitest';
import { fixture } from '../../../helpers/p03-6/stopping-fixture.ts';
import { BINDING_NOW } from '../../../helpers/p03-6/input-binding-fixture.ts';
import { createExecutionStopControl } from '../../../../packages/core/src/application/execution-stop-control.ts';
import { createSqliteAttemptAccess } from '../../../../packages/core/src/adapters/sqlite/attempt-store.ts';
import { createSqliteAtomicCommandStore } from '../../../../packages/core/src/adapters/sqlite/atomic-commands.ts';
import { createVerificationStopControl } from '../../../../packages/core/src/application/verification-stop-control.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../../packages/core/src/ports/runtime-capabilities.ts';
import { acquireWriterLock, startHost } from '../../../../packages/host/src/index.ts';
import { createIsolatedHostEnvironment } from '../../../helpers/host/index.ts';

async function waitFor(predicate: () => boolean, label: string) {
  const deadline = Date.now() + 8000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
function alive(pid: number) { try { process.kill(pid, 0); return true; } catch { return false; } }
const writer = "const fs=require('node:fs');process.on('SIGTERM',()=>{});setInterval(()=>fs.appendFileSync('heartbeat','x'),20)";
const tree = `const fs=require('node:fs');const {spawn}=require('node:child_process');process.on('SIGTERM',()=>{});const child=spawn(process.execPath,['-e',${JSON.stringify(writer)}],{stdio:'ignore'});fs.writeFileSync('pids.json',JSON.stringify([process.pid,child.pid]));setInterval(()=>fs.appendFileSync('heartbeat','p'),20)`;

// Real checks and crash/restart/resume are retained in the companion regression
// assets listed in STOPPING.md; these tests add enabled-model coverage.
describe('F-006 Phase real supervised process and isolation', () => {
  it.each([true, false])('stop proof=%s: group absence or durable quarantine with no second writer', async confirmed => {
    const f = await fixture({ script: { schemaVersion: 1, steps: [{ op: 'tool_command', name: 'tree' }, { op: 'await_gate', name: 'hang' }] },
      toolCommands: { tree: { argv: [process.execPath, '-e', tree], timeoutMs: 30000 } } }, { runStopModel: true });
    let pids: number[] = [];
    try {
      await f.start({ limits: { timeoutMs: 30000, maxEvents: 100, maxOutputBytes: 1048576 } });
      const root = f.workspace.canonicalPath;
      await waitFor(() => existsSync(join(root, 'pids.json')) && existsSync(join(root, 'heartbeat')), 'parent/child writing');
      pids = JSON.parse(readFileSync(join(root, 'pids.json'), 'utf8')) as number[];
      expect(pids.every(alive)).toBe(true);
      const atomic = createSqliteAtomicCommandStore(f.session, { nowUtcMs: () => BINDING_NOW }, { runStop: true });
      const revision = (f.query('SELECT revision FROM runs WHERE id=?', f.runId) as { revision: number }).revision;
      const cancel = atomic.transact('execution.cancel', tx => tx.requestExecutionCancel({ projectId: f.projectId, targetKind: 'run', targetId: f.runId, expectedRevision: revision, commandId: randomUUID() }));
      const stop = createExecutionStopControl({ atomic, attempts: createSqliteAttemptAccess(f.session), resources: f.resources,
        runStopModel: true, nowUtcMs: () => BINDING_NOW,
        stopRuntime: confirmed ? identity => f.service.cancel(identity) : async () => null,
        verifiers: createVerificationStopControl({ waitMs: 2000 }),
        publishEvidence: async (projectId, operationId, evidence) => {
          const body = Buffer.from(JSON.stringify(evidence));
          return (await f.publisher.publishArtifact({ projectId, kind: 'execution_stop_evidence', mediaType: 'application/json', expectedHash: createHash('sha256').update(body).digest('hex'), locator: `stops/${operationId}.json`, content: [body] })).artifact.id;
        } });
      const outcome = await stop.stop({ projectId: f.projectId, stopOperationId: cancel.stopOperationId! });
      expect(outcome?.stopConfirmed).toBe(confirmed);
      if (confirmed) {
        await waitFor(() => pids.every(pid => !alive(pid)), 'process group absent');
        const size = statSync(join(root, 'heartbeat')).size;
        await new Promise(resolve => setTimeout(resolve, 80));
        expect(statSync(join(root, 'heartbeat')).size).toBe(size);
        expect(f.resources.read(f.identity).leases).toHaveLength(0);
        expect(f.query('SELECT status FROM runs WHERE id=?', f.runId)).toEqual({ status: 'cancelled' });
      } else {
        expect(f.query('SELECT status FROM attempts WHERE id=?', f.identity.attemptId)).toEqual({ status: 'interrupted' });
        expect(f.query('SELECT status FROM runs WHERE id=?', f.runId)).toEqual({ status: 'cancelling' });
        expect(f.resources.read(f.identity).leases.every(lease => lease.state === 'quarantined')).toBe(true);
        expect(f.session.transactWrite('phase.second-writer', () => f.resources.beginLaunchInTransaction(f.identity))).toMatchObject({ authorized: false });
      }
      console.info('F006_PHASE_EVIDENCE', JSON.stringify({ confirmed, pids, processIdentities: f.processes.map(handle => handle.identity),
        stop: atomic.getExecutionStopOperation(f.projectId, cancel.stopOperationId!), leases: f.resources.read(f.identity).leases,
        run: f.query('SELECT status,revision FROM runs WHERE id=?', f.runId), attempt: f.query('SELECT status,execution_version,owner_id,host_instance_id FROM attempts WHERE id=?', f.identity.attemptId) }));
    } finally { await f.dispose(); expect(pids.every(pid => !alive(pid))).toBe(true); }
  });
});

describe('F-006 Phase real Host singleton lock and drain barrier', () => {
  beforeAll(() => { execFileSync(process.execPath, ['scripts/build-host-lock.ts'], { timeout: 60000 }); });
  it('unconfirmed drain keeps the lock; explicit retry closes before lock acquisition and restart', async () => {
    const env = createIsolatedHostEnvironment({ prefix: 'shiploop-f006-phase-' });
    const { canonicalRoot } = env.dataRoot('root');
    let confirmed = false;
    const options = { dataRoot: canonicalRoot, capabilityCatalog: createStaticRuntimeCapabilityCatalog([]), env: {},
      activityGate: { enterQuiesce: () => ({ accepted: 1 }), awaitQuiesce: async () => ({ confirmed, pending: confirmed ? [] : ['writer'] }) } };
    const host = await startHost(options);
    try {
      expect(await host.requestSignalShutdown()).toBe('unconfirmed');
      await expect(acquireWriterLock({ canonicalRoot, timeoutMs: 0 })).rejects.toMatchObject({ code: 'owner_unknown' });
      confirmed = true;
      expect(await host.requestSignalShutdown()).toBe('completed');
      expect(existsSync(join(canonicalRoot, 'host', 'discovery.json'))).toBe(false);
      const lock = await acquireWriterLock({ canonicalRoot, timeoutMs: 0 }); lock.releaseAfterWritesClosed();
      const restarted = await startHost(options);
      try {
        expect(restarted.hostInstanceId).not.toBe(host.hostInstanceId);
        env.evidence.record('f006.host-drain-restart', { previous: host.hostInstanceId, current: restarted.hostInstanceId, competingWriterRejected: true });
      } finally { await restarted.close(); }
    } finally { confirmed = true; await host.close(); await env.dispose(); }
  });
});
