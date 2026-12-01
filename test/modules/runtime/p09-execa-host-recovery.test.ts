/** P09 Phase-only real resources. Not imported by the Task check. No model/credentials. */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { startHost, connectToHost } from '../../../packages/host/src/index.ts';
import { createLocalOwnerPrincipal, createStaticRuntimeCapabilityCatalog } from '../../../packages/core/src/index.ts';
import { createBaselineExecutionService } from '../../../packages/core/src/application/baseline-execution.ts';
import { createBaselineWorkspaceReader } from '../../../packages/core/src/adapters/fs/baseline-workspace.ts';
import { createBaselineRepositoryGuard } from '../../../packages/core/src/adapters/fs/baseline-repository-guard.ts';
import { createSqliteAtomicCommandStore } from '../../../packages/core/src/adapters/sqlite/atomic-commands.ts';
import { openSqliteStorageSession } from '../../../packages/core/src/adapters/sqlite/session.ts';
import type { SqliteStorageSession } from '../../../packages/core/src/adapters/sqlite/session.ts';
import { createCommandProcessAdapter } from '../../../packages/core/src/adapters/process/command-process.ts';
import type { CommandProcessIdentity, CommandProcessPort, CommandProcessResult } from '../../../packages/core/src/ports/command-process.ts';
import { createRestrictedPrincipal } from '../../helpers/p02-2/principals.ts';
import { createBaselineFixture } from '../../helpers/p02-3/index.ts';
import { openBindingFixture } from '../../helpers/p03-6/input-binding-fixture.ts';
import { createIsolatedHostEnvironment } from '../../helpers/host/index.ts';
import type { ManagedChild } from '../../helpers/host/index.ts';
import { git } from '../../helpers/git-repo.ts';
import { matrixStopProbe, processRows, until, type ProcessMatrixBackend } from '../../helpers/process-matrix.ts';
import { hostRecoveryScenarios, classifyHostRecoveryEvidence, redactHostRecoveryEvidence, type HostRecoveryScenario } from '../../helpers/process-recovery-matrix.ts';
import { createSqliteAttemptLifecycleStore } from '../../../packages/core/src/adapters/sqlite/attempt-lifecycle-store.ts';
import { createWorkWorkspaceAuthority } from '../../../packages/core/src/adapters/fs/work-workspace.ts';
import { createWorkStartupRecovery } from '../../../packages/core/src/application/work-startup-recovery.ts';
import { createSqliteWorkResourceAccess } from '../../../packages/core/src/adapters/sqlite/work-resources.ts';
import { createSqliteWorkStartupRecoveryStore } from '../../../packages/core/src/adapters/sqlite/work-startup-recovery.ts';

const owner = createLocalOwnerPrincipal();
const catalog = createStaticRuntimeCapabilityCatalog([]);
const secret = 'p09-known-sensitive-marker';
const hostChild = fileURLToPath(new URL('../../helpers/p03-9/recovery-host-child.ts', import.meta.url));

function evidence(id: HostRecoveryScenario, backend: ProcessMatrixBackend) {
  // Outside the resource root: deletion never removes evidence. Failed roots remain intact.
  const directory = mkdtempSync(join(tmpdir(), `shiploop-p09-${id}-${backend}-evidence-`));
  const facts: Record<string, boolean> = {};
  const observations: Record<string, unknown> = { id, backend, status: 'not_run', node: process.version, platform: process.platform,
    testedSourceCommit: git(['rev-parse', 'HEAD'], process.cwd()).trim() };
  let ownedGroupsAbsent = false;
  function save() {
    writeFileSync(join(directory, 'manifest.json'), JSON.stringify(redactHostRecoveryEvidence({
      ...observations, ...classifyHostRecoveryEvidence(id, { facts, ownedGroupsAbsent }), facts,
    }, [secret]), null, 2) + '\n');
  }
  return {
    observations, facts, directory,
    check(key: string, condition: boolean) { facts[key] = condition; save(); expect(condition, `${id}:${key}`).toBe(true); },
    async finish(stopped: boolean) { ownedGroupsAbsent = stopped; facts.cleanupEvidence = stopped; save();
      return classifyHostRecoveryEvidence(id, { facts, ownedGroupsAbsent }); },
    save,
  };
}
function snapshot(db: SqliteStorageSession) {
  return Object.fromEntries(['attempts', 'tasks', 'workspace_leases', 'sessions', 'managed_workspaces', 'runs',
    'execution_batches', 'run_dispatch_claims', 'execution_slot_claims', 'baseline_occupancy',
    'baseline_operations', 'baseline_check_results', 'baseline_authorizations', 'state_events']
    .map(table => [table, db.database.prepare(`SELECT * FROM ${table}`).all()]));
}
async function cleanupOwned(identities: readonly CommandProcessIdentity[], backend: ProcessMatrixBackend) {
  const stops: Array<{ identity: CommandProcessIdentity; stop: unknown }> = [];
  let confirmed = true;
  for (const identity of identities) {
    try {
      const stop = await createCommandProcessAdapter({ backend }).recoverStop!(identity);
      stops.push({ identity, stop });
      confirmed = stop.confirmed && confirmed;
    } catch { confirmed = false; stops.push({ identity, stop: { confirmed: false, reason: 'cleanup_probe_failed' } }); }
  }
  try {
    const remaining = (await processRows()).filter(row => identities.some(identity => row.processGroupId === identity.processGroupId));
    return { confirmed: confirmed && remaining.length === 0, stops, remaining };
  } catch { return { confirmed: false, stops, remaining: null }; }
}

async function artifactText(app: Awaited<ReturnType<typeof startHost>>['core'], projectId: string, artifactId: string) {
  const read = await app.artifactFileStore.openFinalRead({ projectId, artifactId });
  const chunks: Buffer[] = [];
  for await (const bytes of read.stream) chunks.push(Buffer.from(bytes));
  return Buffer.concat(chunks).toString('utf8');
}

// Every scenario is executable; the Task invokes only t008.test.ts, so these remain not_run.
describe('P09 Phase required Host/Git/SQLite recovery', () => {
  for (const backend of ['execa', 'native'] as const) {
    for (const id of ['normal', 'unauthorized', 'cwd', 'environment', 'redaction', 'truncation'] as const) {
      it(`[case:${id}:${backend}] checks real preflight, durable release and formal evidence`, async () => {
        const e = evidence(id, backend);
        const box = createBaselineFixture({ prefix: 'shiploop-p09-host-', extraSecrets: [secret] });
        const root = box.dataRoot();
        e.observations.root = box.root;
        let host: Awaited<ReturnType<typeof startHost>> | undefined;
        let db: SqliteStorageSession | undefined;
        let execution: ReturnType<typeof createBaselineExecutionService> | undefined;
        const identities: CommandProcessIdentity[] = [];
        const results: CommandProcessResult[] = [];
        let passed = false;
        try {
          host = await startHost({ dataRoot: root, capabilityCatalog: catalog, commandProcessBackend: backend, env: {} });
          const app = host.core;
          db = openSqliteStorageSession({ path: app.pathService.databaseFilePath() });
          const projectId = (await app.projectService.registerRepository({ repositoryPath: box.repos.withHead, displayName: 'p09' })).project.id;
          e.observations.projectId = projectId;
          e.observations.hostInstanceId = host.hostInstanceId;
          e.observations.before = snapshot(db);
          e.check('hostIdentity', !!host.hostInstanceId);
          // A baseline has an operation, not a work Attempt; preserve the explicit null in evidence.
          e.observations.attemptId = null;
          e.check('attemptIdentity', true);
          const commit = git(['rev-parse', 'HEAD'], box.repos.withHead).trim();
          e.observations.commit = commit;
          e.check('commit', /^[a-f0-9]{40,64}$/.test(commit));
          const real = createCommandProcessAdapter({ backend });
          let releaseAfterStop = false;
          let durable = false;
          execution = createBaselineExecutionService({ commands: app.commandService,
            atomicStore: createSqliteAtomicCommandStore(db), baselines: app.baselineStore, state: app.stateStore,
            inspector: app.repositoryInspector, workspace: createBaselineWorkspaceReader(), repositoryGuard: createBaselineRepositoryGuard(),
            artifacts: app.artifactStore, files: app.artifactFileStore,
            environmentDirectory: { resolveEnvironmentRef: () => null }, resolveEnvironment: () => ({ PATH: '/usr/bin:/bin' }),
            processes: { ...real, async start(request, confirm, signal) {
              const handle = await real.start(request, async identity => {
                const ack = await confirm(identity);
                identities.push(identity);
                const slot = app.baselineStore.readBaselineOccupancy();
                e.observations.identityCommit = slot;
                durable = slot.processIdentity?.launchId === identity.launchId;
                return ack;
              }, signal);
              void handle.result.then(result => {
                results.push(result);
                const slot = app.baselineStore.readBaselineOccupancy();
                e.observations.beforeRelease = slot;
                releaseAfterStop = result.stop.confirmed && slot.holderOperationId !== null
                  && slot.processIdentity?.launchId === handle.identity.launchId;
              }).catch(() => { releaseAfterStop = false; });
              return handle;
            } },
          });
          const sentinel = join(box.root, 'unapproved-side-effect');
          const source = id === 'truncation'
            ? 'process.stdout.write("x".repeat(10*1024*1024))'
            : `console.log("authorization: ${secret}\\ncheck complete")`;
          const check = { checkKey: 'check', kind: 'command', required: true, timeoutMs: 15_000,
            argv: [process.execPath, '-e', ['unauthorized', 'cwd', 'environment'].includes(id)
              ? `require('fs').writeFileSync(${JSON.stringify(sentinel)},'bad')` : source],
            ...(id === 'cwd' ? { cwdRef: '../escape' } : {}),
            ...(id === 'environment' ? { environmentRef: 'unapproved' } : {}) };
          const plan = { checks: [check] };
          const request = async () => {
            const preview = await app.baselineService.previewBaseline(owner, projectId, { plan });
            return { schemaVersion: 5, commandId: randomUUID(), operation: 'baseline.run', scope: { kind: 'project', projectId },
              issuedAt: new Date().toISOString(), payload: { decision: 'authorize', plan, previewDigest: preview.previewDigest } };
          };
          if (id === 'unauthorized' || id === 'cwd' || id === 'environment') {
            const principal = id === 'unauthorized' ? createRestrictedPrincipal({ capabilities: ['baseline.read'], projectScope: { kind: 'allowlist', projectIds: [projectId] } }) : owner;
            await expect((async () => execution!.submit(principal, await request()))()).rejects
              .toMatchObject({ code: id === 'unauthorized' ? 'forbidden' : 'invalid_input' });
            e.check('preflightRejected', true);
            e.check('noCommandSideEffect', !existsSync(sentinel));
            e.check('noProcessRelease', identities.length === 0);
            e.observations.processIdentity = null;
            e.check('processIdentity', identities.length === 0);
          } else {
            const receipt = await execution.submit(owner, await request());
            if (receipt.status !== 'accepted') throw new Error('Expected accepted baseline');
            e.observations.operationId = receipt.operationId;
            await execution.waitForIdle();
            const checks = app.baselineStore.listBaselineCheckResults(receipt.operationId);
            e.observations.checks = checks;
            e.observations.processIdentity = identities;
            e.observations.results = results;
            e.check('processIdentity', identities.length === 1 && identities[0]!.pid > 1);
            const artifacts = (await app.artifactStore.listArtifacts(projectId)).records.filter(a => a.kind === 'baseline-evidence' && a.status === 'ready');
            expect(artifacts).toHaveLength(1);
            const reportText = await artifactText(app, projectId, artifacts[0]!.id);
            const report = JSON.parse(reportText) as { exitCode: number | null; startedAtUtcMs: number; endedAtUtcMs: number; durationMs: number;
              integrity: { complete: boolean; gaps: string[] }; tail: string };
            e.observations.report = JSON.parse(reportText);
            const output = checks[0]?.outputArtifactId ? await artifactText(app, projectId, checks[0].outputArtifactId) : '';
            e.check('diagnosticsRedacted', !JSON.stringify({ checks, report }).includes(secret));
            if (id === 'truncation') {
              e.check('formalArtifactIncomplete', !report.integrity.complete && report.integrity.gaps.length > 0 && checks[0]?.status !== 'passed');
              e.check('exitResult', results.length === 1 && results[0]!.stop.confirmed && results[0]!.reason !== null);
            } else {
              e.check('exitResult', results[0]?.exitCode === 0 && checks[0]?.exitCode === 0 && checks[0]?.status === 'passed');
              e.check('formalArtifactRedacted', output.includes('[REDACTED]') && !output.includes(secret) && !reportText.includes(secret));
            }
            if (id === 'normal') {
              e.check('durableBeforeRelease', durable);
              e.check('timeSummary', report.endedAtUtcMs >= report.startedAtUtcMs && report.durationMs === report.endedAtUtcMs - report.startedAtUtcMs);
              e.check('releaseAfterStop', releaseAfterStop && app.baselineStore.readBaselineOccupancy().holderOperationId === null);
              // The same selected supervised Port performs a real representative worktree mutation.
              const worktree = join(box.root, 'representative-worktree');
              const worktreeIdentity: CommandProcessIdentity[] = [];
              const handle = await real.start({ argv: ['/usr/bin/git', 'worktree', 'add', '--detach', worktree, commit], cwd: box.repos.withHead,
                environment: { PATH: '/usr/bin:/bin', GIT_TERMINAL_PROMPT: '0' }, timeoutMs: 15_000, maxInputBytes: 65536, maxOutputBytes: 65536 }, async identity => {
                // Test-only durable journal in this temporary SQLite database, before release.
                db!.database.exec('CREATE TABLE IF NOT EXISTS p09_process_evidence (launch_id TEXT PRIMARY KEY, identity TEXT NOT NULL)');
                db!.database.prepare('INSERT INTO p09_process_evidence VALUES (?, ?)').run(identity.launchId, JSON.stringify(identity));
                expect(db!.database.prepare('SELECT identity FROM p09_process_evidence WHERE launch_id = ?').get(identity.launchId))
                  .toEqual({ identity: JSON.stringify(identity) });
                worktreeIdentity.push(identity);
                identities.push(identity);
                return { launchId: identity.launchId };
              });
              for await (const _ of handle.output) { /* drain bounded Port output */ }
              const result = await handle.result;
              e.observations.worktree = { worktree, identity: worktreeIdentity, result };
              e.check('worktreeResult', result.exitCode === 0 && (await handle.stopped).confirmed && git(['rev-parse', 'HEAD'], worktree).trim() === commit);
            }
          }
          e.observations.after = snapshot(db);
          e.check('sqliteBeforeAfter', !!e.observations.before && !!e.observations.after);
          e.observations.gitStatus = git(['status', '--porcelain=v1'], box.repos.withHead);
          e.check('gitStatus', git(['rev-parse', 'HEAD'], box.repos.withHead).trim() === commit);
          passed = true;
        } finally {
          // Failure never deletes the scene. Only verified identities may be stopped.
          const cleanup = await cleanupOwned(identities, backend);
          e.observations.cleanup = cleanup;
          let stopped = cleanup.confirmed;
          if (execution) { for (const operationId of execution.activeOperationIds()) await execution.cancel(owner, String(e.observations.projectId ?? ''), operationId); await execution.waitForIdle(); }
          if (host) await host.close().catch(() => { stopped = false; });
          db?.close();
          const result = await e.finish(stopped);
          if (passed && result.cleanupAllowed) await box.dispose();
          e.observations.resourcesRemoved = passed && result.cleanupAllowed;
          e.save();
          expect(result.status, `Evidence retained: ${e.directory}`).toBe('pass');
        }
      }, 90_000);
    }

    for (const id of ['restart', 'identity-mismatch', 'census-failure'] as const) {
      it(`[case:${id}:${backend}] uses a killed Host, fresh SQLite and fenced recovery`, async () => {
        const e = evidence(id, backend);
        const env = createIsolatedHostEnvironment({ prefix: 'shiploop-p09-restart-' });
        const f = await openBindingFixture({ confirmProjectProfile: true });
        const markerDir = join(f.box.root, 'host-markers');
        mkdirSync(markerDir);
        e.observations.root = f.box.root;
        const probe = openSqliteStorageSession({ path: f.box.dbPath });
        const children: ManagedChild[] = [];
        let identity: CommandProcessIdentity | undefined;
        let passed = false;
        const config = { dataRoot: f.box.dataRoot, markerDir, backend, stopGraceMs: 200, stopConfirmMs: 1000,
          script: { schemaVersion: 1, steps: [{ op: 'tool_command', name: 'writer' }] },
          toolCommands: { writer: { argv: [process.execPath, '-e',
            "const fs=require('fs');process.on('SIGTERM',()=>{});fs.writeFileSync('user-change','preserved');setInterval(()=>fs.appendFileSync('heartbeat','x'),20)"],
            environment: {}, timeoutMs: 120_000 } } };
        async function spawn(config: Record<string, unknown>) {
          const child = env.processes.spawn({ scriptPath: hostChild, config, cwd: env.sandboxRoot, env: env.childEnv(), requireInside: env.sandboxRoot });
          children.push(child);
          await child.waitReady(30_000); child.releaseGo();
          return { child, ready: await child.waitMessage('host_ready', 40_000) };
        }
        function starts() { const path = join(markerDir, 'runtime-starts.jsonl'); return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean) : []; }
        try {
          const first = await spawn(config);
          e.observations.firstHost = first.ready;
          await until(() => starts().length === 1, 'Runtime admitted', 40_000);
          const workspace = () => probe.database.prepare('SELECT canonical_path FROM managed_workspaces').get() as { canonical_path: string } | undefined;
          await until(() => !!workspace() && existsSync(join(workspace()!.canonical_path, 'heartbeat')), 'writer heartbeat', 15_000);
          const path = workspace()!.canonical_path;
          const oldAttempt = probe.database.prepare('SELECT * FROM attempts').get() as { id: string; owner_id: string; host_instance_id: string;
            execution_version: number; run_id: string; task_id: string };
          const durable = createSqliteWorkResourceAccess(probe, { workspaceAuthority: f.authority }).readForRecovery({
            projectId: f.projectId, attemptId: oldAttempt.id, owner: oldAttempt.owner_id,
            hostInstanceId: oldAttempt.host_instance_id, executionVersion: oldAttempt.execution_version,
          });
          if (durable.processIdentity === null) throw new Error('Missing durable process identity');
          identity = durable.processIdentity;
          e.observations.before = snapshot(probe);
          e.observations.processIdentity = identity;
          e.observations.attempt = oldAttempt;
          e.observations.commit = git(['rev-parse', 'HEAD'], path).trim();
          const before = statSync(join(path, 'heartbeat')).size;
          await until(() => statSync(join(path, 'heartbeat')).size > before, 'durable identity and still writing');
          if (id === 'restart') e.check('durableWritingBarrier', !!identity.launchId);
          if (id !== 'restart') {
            // Freeze only the supervisor whose live OS identity has just been verified.
            const row = (await processRows()).find(row => row.pid === identity!.pid);
            expect(row).toMatchObject({ startTime: identity.startTime, processGroupId: identity.processGroupId });
            expect(row!.command.endsWith(` ${identity.launchId}`)).toBe(true);
            process.kill(identity.pid, 'SIGSTOP');
          }
          expect(first.child.kill('SIGKILL')).toBe(true);
          expect((await first.child.exited).signal).toBe('SIGKILL');
          if (id === 'restart') e.check('hostKilled', true);
          if (id !== 'restart') {
            const signals: string[] = [];
            const base = matrixStopProbe((_pgid, signal) => signals.push(signal));
            let probeCalls = 0;
            const faulty: CommandProcessPort = createCommandProcessAdapter({ backend, stopProbe: id === 'census-failure'
              ? { ...base, readSupervisorRow: async () => { probeCalls++; throw new Error('Injected census failure'); },
                listGroupMembers: async () => { probeCalls++; throw new Error('Injected census failure'); } }
              : { ...base, readSupervisorRow: async pid => { probeCalls++; const row = await base.readSupervisorRow(pid); return row ? { ...row, startTime: 'mismatch' } : null; } } });
            // Recover from a new SQLite connection with an injected OS probe, never the old Handle.
            const fresh = openSqliteStorageSession({ path: f.box.dbPath });
            try {
              const recovery = createWorkStartupRecovery({ store: createSqliteWorkStartupRecoveryStore(fresh), process: faulty,
                publishEvidence: async (_projectId, value) => {
                  const bytes = Buffer.from(JSON.stringify(value));
                  const { createHash } = await import('node:crypto');
                  return (await f.publisher.publishArtifact({ projectId: f.projectId, kind: 'workspace_evidence', mediaType: 'application/json',
                    expectedHash: createHash('sha256').update(bytes).digest('hex'), locator: `p09/${randomUUID()}`, content: [bytes] })).artifact.id;
                } });
              await recovery.recover();
            } finally { fresh.close(); }
            e.observations.faultProbe = { calls: probeCalls, signals };
            e.check('noUnknownSignal', probeCalls > 0 && signals.length === 0);
            expect((await processRows()).some(row => row.processGroupId === identity!.processGroupId)).toBe(true);
            e.check('occupancyRetained', probe.database.prepare('SELECT * FROM workspace_leases').all().length > 0);
            const uncertainSize = statSync(join(path, 'heartbeat')).size;
            await until(() => statSync(join(path, 'heartbeat')).size > uncertainSize, 'unknown group remains writing');
            // Claiming the same authorized workspace must fail while the old owner remains fenced.
            const resources = createSqliteWorkResourceAccess(probe, { workspaceAuthority: f.authority });
            let rejected = false;
            try {
              const second = probe.transactWrite('p09.overlapping-launch', () => resources.beginLaunchInTransaction({
                projectId: f.projectId, attemptId: oldAttempt.id, owner: oldAttempt.owner_id,
                hostInstanceId: oldAttempt.host_instance_id, executionVersion: oldAttempt.execution_version,
              }));
              rejected = !second.authorized;
            } catch (error) {
              expect(error).toMatchObject({ kind: 'ownership', details: { reason: 'stale_execution_identity' } });
              rejected = true;
            }
            e.check('secondStartRejected', rejected && starts().length === 1);
            e.check('realEvidenceRestored', (await createCommandProcessAdapter({ backend }).recoverStop!(identity)).confirmed);
          }
          const restart = await spawn({ ...config, toolCommands: undefined, script: { schemaVersion: 1, steps: [{ op: 'message', role: 'assistant', text: 'no replay' }] } });
          e.observations.secondHost = restart.ready;
          await until(async () => !(await processRows()).some(row => row.processGroupId === identity!.processGroupId), 'old group absent', 15_000);
          const absent = !(await processRows()).some(row => row.processGroupId === identity!.processGroupId);
          expect(absent).toBe(true);
          const attempt = probe.database.prepare('SELECT status FROM attempts WHERE id = ?').get(oldAttempt.id) as { status: string };
          expect(attempt.status).toBe('interrupted');
          expect(readFileSync(join(path, 'user-change'), 'utf8')).toBe('preserved');
          expect(starts()).toHaveLength(1);
          const lifecycle = createSqliteAttemptLifecycleStore(probe, { workspaceAuthority: createWorkWorkspaceAuthority({ authorizedRoots: [f.box.root] }) });
          const beforeLate = probe.database.prepare('SELECT status, revision, execution_version FROM tasks WHERE id = ?').get(oldAttempt.task_id);
          const late = lifecycle.apply({ projectId: f.projectId, runId: oldAttempt.run_id, taskId: oldAttempt.task_id,
            attemptId: oldAttempt.id, owner: oldAttempt.owner_id, hostInstanceId: oldAttempt.host_instance_id,
            executionVersion: oldAttempt.execution_version, notificationId: randomUUID(), kind: 'runtime_completed', exitCode: 0, evidenceRef: f.requirementArtifactId });
          expect(late).toMatchObject({ disposition: 'ignored', reason: 'stale_execution_identity' });
          expect(probe.database.prepare('SELECT status, revision, execution_version FROM tasks WHERE id = ?').get(oldAttempt.task_id)).toEqual(beforeLate);
          e.observations.lateResult = { before: beforeLate, receipt: late };
          if (id === 'restart') {
            e.check('freshHostAndConnection', first.ready.hostInstanceId !== restart.ready.hostInstanceId);
            e.check('oldGroupAbsent', absent);
            e.check('attemptInterrupted', attempt.status === 'interrupted');
            e.check('changesPreserved', existsSync(path) && readFileSync(join(path, 'user-change'), 'utf8') === 'preserved');
            e.check('noReplay', starts().length === 1 && probe.database.prepare('SELECT * FROM attempts').all().length === 1);
          } else e.check('lateResultFenced', late.disposition === 'ignored');
          const client = await connectToHost({ canonicalRoot: f.box.dataRoot });
          try {
            const run = probe.database.prepare('SELECT revision FROM runs').get() as { revision: number };
            await expect(client.resumeExecution({ projectId: f.projectId, runId: f.runId, expectedRevision: run.revision })).rejects.toMatchObject({ code: 'resource_busy' });
          } finally { client.close(); }
          e.observations.after = snapshot(probe);
          e.observations.gitStatus = git(['status', '--porcelain=v1'], path);
          e.check('gitStatus', String(e.observations.gitStatus).includes('user-change'));
          e.check('sqliteBeforeAfter', !!e.observations.before && !!e.observations.after);
          e.check('hostIdentity', !!first.ready.hostInstanceId && !!restart.ready.hostInstanceId);
          e.check('attemptIdentity', !!oldAttempt.id);
          e.check('commit', /^[a-f0-9]{40,64}$/.test(String(e.observations.commit)));
          e.check('processIdentity', identity.pid > 1 && !!identity.startTime);
          passed = true;
        } finally {
          let stopped = true;
          const hostCleanup: unknown[] = [];
          for (const child of children) {
            try { hostCleanup.push({ pid: child.pid, exit: await child.verifyStopped({ stepMs: 1000 }) }); }
            catch { stopped = false; hostCleanup.push({ pid: child.pid, confirmed: false }); }
          }
          const cleanup = await cleanupOwned(identity ? [identity] : [], backend);
          e.observations.cleanup = { ...cleanup, hosts: hostCleanup };
          stopped = stopped && cleanup.confirmed;
          probe.close();
          f.session.close();
          const result = await e.finish(stopped);
          if (passed && result.cleanupAllowed) { f.box.cleanup(); await env.dispose(); }
          e.observations.resourcesRemoved = passed && result.cleanupAllowed;
          e.save();
          expect(result.status, `Evidence retained: ${e.directory}`).toBe('pass');
        }
      }, 120_000);
    }
  }
});

// The registry is consumed by the Phase/CI scope task; no automatic execution status mutation.
export const phaseScenarioIds = hostRecoveryScenarios.map(row => row.id);
