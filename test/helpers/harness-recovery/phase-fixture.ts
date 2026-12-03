import { createLocalOwnerPrincipal } from '../../../packages/core/src/ports/authorization.ts';
/** Phase-only resources. Local t010 never imports this module. */
import { fork, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { startHost, connectToHost, type RunningHost } from '../../../packages/host/src/index.ts';
import { createCommandProcessAdapter, observeCommandProcessStopped, realStopProbe } from '../../../packages/core/src/adapters/process/command-process.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../packages/core/src/ports/runtime-capabilities.ts';
import { createWorkResourceStopVerifier } from '../../../packages/core/src/application/work-resource-stop.ts';
import { createSqliteWorkResourceAccess } from '../../../packages/core/src/adapters/sqlite/work-resources.ts';
import type { CommandProcessHandle, CommandProcessIdentity } from '../../../packages/core/src/ports/command-process.ts';
import { openProcessRecoveryFixture } from '../process-recovery-matrix.ts';
import { openBindingFixture } from '../p03-6/input-binding-fixture.ts';
import { matrixStopProbe, processRows, until } from '../process-matrix.ts';
import { git } from '../git-repo.ts';
import { FAULT_SCENARIOS } from '../harness-faults/scenarios.ts';
import { runFaultScenario } from '../harness-faults/phase-fixture.ts';
import { aggregateRecoveryEvidence, validateFaultParameters, type RecoveryScenario } from './scenarios.ts';
import { runGitRecovery } from './git-phase.ts';
const writer = fileURLToPath(new URL('./writer.mjs', import.meta.url));
const loader = fileURLToPath(new URL('../node-ts-loader/register.mjs', import.meta.url));
const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const size = (path: string) => existsSync(path) ? statSync(path).size : 0;
function bounded<T>(promise: Promise<T>, timeoutMs = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([promise, new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('cleanup_deadline')), timeoutMs);
  })]).finally(() => clearTimeout(timer));
}
function message(child: ChildProcess, kind: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); child.off('message', onMessage); child.off('exit', onExit); child.off('error', onError); };
    const onMessage = (v: unknown) => { if (v && typeof v === 'object' && 'kind' in v && v.kind === kind) { cleanup(); resolve(v as Record<string, unknown>); } };
    const onExit = () => { cleanup(); reject(new Error('host_exited_before_barrier')); };
    const onError = (e: Error) => { cleanup(); reject(e); };
    const timer = setTimeout(() => { cleanup(); reject(new Error(`host_barrier_timeout:${kind}`)); }, 10000);
    child.on('message', onMessage); child.once('exit', onExit); child.once('error', onError);
  });
}

export async function runRecoveryScenario(scenario: RecoveryScenario): Promise<void> {
  if (process.platform !== 'darwin') throw new Error('requires_macos');
  validateFaultParameters({deadlineMs: 6000, graceMs: 100, stopMs: 2000});
  const evidenceRoot = mkdtempSync(join(tmpdir(), `shiploop-f010-${scenario.id}-evidence-`));
  const facts: {fact: string; ref: string; sha256: string}[] = [];
  const saveFact = (fact: string, value: unknown) => {
    const body = JSON.stringify(value, null, 2) + '\n';
    const ref = join(evidenceRoot, `${fact}.json`); writeFileSync(ref, body, {mode: 0o600});
    facts.push({fact, ref, sha256: hash(body)});
  };
  let failure: unknown;
  let cleanup: 'confirmed' | 'unknown' = 'unknown';
  let childHost: ChildProcess | undefined, childHostIdentity: Awaited<ReturnType<typeof processRows>>[number] | undefined;
  let host: RunningHost | undefined;
  let retainedRoot: string | null = null;
  let f: Awaited<ReturnType<typeof openProcessRecoveryFixture>> | undefined;
  const owned: CommandProcessIdentity[] = [], handles: CommandProcessHandle[] = [], drains: Promise<void>[] = [];
  const port = createCommandProcessAdapter({ stopGraceMs: 100, stopConfirmMs: 2000,
    stopProbe: matrixStopProbe((pgid, signal) => observations.push({pgid, signal, at: Date.now()})) });
  const observations: unknown[] = [];
  writeFileSync(join(evidenceRoot, 'report.json'), JSON.stringify({scenario: scenario.id, status: 'not_run'}));
  try {
    // Reuse P09-7's actual completion/cancel and late event/result delivery, no copied state machine.
    if (scenario.id === 'duplicate-cancel-complete' || scenario.id === 'lease-late-result') {
      const reuse = FAULT_SCENARIOS.find(s => s.id === (scenario.id === 'duplicate-cancel-complete' ? 'cancel-complete' : 'late-generation'))!;
      const ref = await runFaultScenario(reuse);
      const bytes = readFileSync(ref);
      observations.push({reused: reuse.id, ref, sha256: hash(bytes), report: JSON.parse(bytes.toString())});
    }
    f = await openProcessRecoveryFixture(true, scenario.id === 'audit-cleanup-failure' ? 'flush-failed' : 'ended', async binding => {
      retainedRoot = binding.box.root;
      // Host starts before an Attempt exists; its startup recovery must not fence this new execution.
      if (scenario.id === 'host-loss') {
        childHost = fork(fileURLToPath(new URL('./host-child.ts', import.meta.url)), [binding.box.dataRoot], {
          execArgv: ['--no-warnings', '--import', loader], env: {PATH: '/usr/bin:/bin'}, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        });
        const ready = message(childHost, 'host-ready');
        void ready.catch(() => {});
        childHostIdentity = (await processRows()).find(row => row.pid === childHost!.pid);
        if (!childHostIdentity) throw new Error('host_identity_unknown');
        await ready;
      } else {
        host = await startHost({ dataRoot: binding.box.dataRoot, capabilityCatalog: createStaticRuntimeCapabilityCatalog([
          {runtimeId: 'fake', providers: [{providerId: 'test-provider', models: ['fake-model']}]}]), env: {} });
      }
    });
    retainedRoot = f.box.root;
    // This lane models a crashed writer with incomplete recording, rather than
    // inventing a finalized transcript. OS stop proof and recovery own release.
    f.session.database.prepare('UPDATE attempts SET session_id = ? WHERE id = ?').run(`session-${f.identity.attemptId}`, f.identity.attemptId);
    const current = f;
    const root = join(f.box.root, '.harness-recovery'); mkdirSync(root);
    const refsBefore = git(['show-ref'], f.workspace.canonicalPath);
    const tracked = join(f.workspace.canonicalPath, 'README.md'); writeFileSync(tracked, 'retain tracked progress\n');
    const untracked = join(f.workspace.canonicalPath, 'retain.bin'); writeFileSync(untracked, new Uint8Array([0,255,1]));
    const historyBefore = f.query('SELECT id, execution_version FROM attempts');
    const budgetBefore = f.query('SELECT * FROM runtime_start_reservations');
    const snapshot = () => ({leases: current.session.database.prepare('SELECT * FROM workspace_leases').all(),
      attempts: current.session.database.prepare('SELECT * FROM attempts').all(), tasks: current.session.database.prepare('SELECT * FROM tasks').all(),
      budget: current.session.database.prepare('SELECT * FROM runtime_start_reservations').all()});
    const confirm = async (id: CommandProcessIdentity) => {
      owned.push(id);
      const committed = current.session.transactWrite('phase.confirm', () => current.createResources().confirmLaunchInTransaction(current.identity, id));
      if (!committed.authorized) throw new Error('identity_commit_not_authorized');
      return {launchId: id.launchId};
    };
    let handle: CommandProcessHandle | undefined;
    const startedAt = Date.now();
    if (scenario.id === 'host-loss') {
      const pending = message(childHost!, 'identity');
      childHost!.send({argv: [process.execPath, writer, root], cwd: f.workspace.canonicalPath});
      const raw = await pending;
      // Validate untrusted IPC before giving it any signalling authority.
      const { validateWorkProcessIdentity } = await import('../../../packages/core/src/ports/work-resources.ts');
      const identity = validateWorkProcessIdentity(raw.identity); await confirm(identity);
      childHost!.send({launchId: identity.launchId});
    } else if (scenario.id === 'identity-uncommitted') {
      await expect(port.start({argv: [process.execPath, writer, root], cwd: f.workspace.canonicalPath, environment: {},
        timeoutMs: 10000, maxInputBytes: 65536, maxOutputBytes: 65536}, async id => {
          owned.push(id); throw new Error('injected_identity_commit_failure');
        })).rejects.toMatchObject({reason: 'confirmation_failed'});
      expect(existsSync(join(root, 'parent.ready'))).toBe(false);
      expect(existsSync(join(root, 'child.writes'))).toBe(false);
      saveFact('command-not-executed', {files: [], identities: owned});
      // Authorized launch with no confirmed identity remains uncertain; only a truly unstarted claim is reclaimable.
      expect(() => f!.session.transactWrite('phase.not-unstarted', () => f!.createResources().releaseUnstartedInTransaction(f!.identity))).toThrow();
      const unstartedFixture = await openBindingFixture();
      try {
        const claim = unstartedFixture.claimTask('t-1'); const a = claim.receipt.attempt;
        const identity = {projectId: unstartedFixture.projectId, attemptId: a.id, owner: a.owner, hostInstanceId: a.hostInstanceId, executionVersion: a.executionVersion};
        unstartedFixture.session.transactWrite('phase.unstarted', () => unstartedFixture.createResources().releaseUnstartedInTransaction(identity));
        expect(unstartedFixture.createResources().read(identity).leases).toHaveLength(0);
        saveFact('unstarted-vs-unknown', {authorizedUnknown: snapshot(), trulyUnstarted: unstartedFixture.createResources().read(identity)});
      } finally { unstartedFixture.close(); }
    } else {
      handle = await port.start({ argv: [process.execPath, writer, root], cwd: f.workspace.canonicalPath, environment: {},
        timeoutMs: scenario.id === 'timeout-escalation' ? 6000 : 60000, maxInputBytes: 65536, maxOutputBytes: 65536 }, confirm);
      handles.push(handle);
      const drain = (async () => { for await (const _chunk of handle!.output) { /* bounded drain */ } })();
      void drain.catch(() => {}); drains.push(drain);
    }
    if (scenario.id !== 'identity-uncommitted') {
      for (const role of ['parent', 'child']) {
        await until(() => existsSync(join(root, `${role}.ready`)), `${role} has written`);
        const before = size(join(root, `${role}.writes`));
        await until(() => size(join(root, `${role}.writes`)) > before, `${role} advances`);
      }
      observations.push({barrier: 'writers-ready', snapshot: snapshot(), identities: owned});
      const identity = owned[0]!;
      if (scenario.id === 'timeout-escalation' || scenario.id === 'duplicate-cancel-complete') {
        if (scenario.id === 'duplicate-cancel-complete') {
          const before = snapshot().leases; await Promise.all([handle!.cancel(), handle!.cancel()]);
          expect(snapshot().leases).toEqual(before); saveFact('accepted-keeps-lease', snapshot());
        }
        const result = await handle!.result;
        expect(result).toMatchObject({reason: scenario.id === 'timeout-escalation' ? 'timed_out' : 'cancelled', stop: {confirmed: true}});
        expect(readFileSync(join(root, 'child.signals'), 'utf8')).toContain('SIGTERM ignored');
        expect(observations).toContainEqual(expect.objectContaining({signal: 'SIGKILL', pgid: identity.processGroupId}));
        expect(await observeCommandProcessStopped(identity)).toEqual({confirmed: true});
        observations.push({result, durationMs: Date.now() - startedAt, members: (await processRows()).filter(row => row.processGroupId === identity.processGroupId)});
        if (scenario.id === 'timeout-escalation') {
          saveFact('group-stopped', observations); saveFact('exit-duration', {result, durationMs: Date.now() - startedAt});
          expect(snapshot().leases.length).toBeGreaterThan(0);
          const recovered = await f.recover(); expect(recovered.state.status).toBe('complete');
          expect(snapshot().leases).toHaveLength(0); saveFact('release-after-finalize', {recovered, snapshot: snapshot()});
        } else { saveFact('one-settlement', observations); saveFact('usage-retained', observations); }
      } else if (scenario.group === 'orphan') {
        if (scenario.id === 'host-loss') {
          // Only this exact child Host may be terminated, never a discovery-file PID.
          const row = (await processRows()).find(row => row.pid === childHostIdentity!.pid);
          expect(row?.startTime).toBe(childHostIdentity!.startTime);
          const exited = new Promise<void>(resolve => childHost!.once('exit', () => resolve()));
          childHost!.kill('SIGKILL'); await exited;
        } else { writeFileSync(join(root, 'kill-runner'), 'go');
          await until(async () => !(await processRows()).some(row => row.pid === Number(readFileSync(join(root, 'parent.pid'), 'utf8'))), 'runner gone'); }
        const before = size(join(root, 'child.writes'));
        await until(() => size(join(root, 'child.writes')) > before, 'orphan continues writing after fault');
        saveFact('orphan-writing', {before, after: size(join(root, 'child.writes')),
          members: (await processRows()).filter(row => row.processGroupId === identity.processGroupId)});
        saveFact('persistent-identity', f.createResources().readForRecovery(f.identity));
        // An actual external group is used as the mismatch sentinel; it is never passed to cleanup as this execution.
        const sentinelRoot = join(root, 'sentinel'); mkdirSync(sentinelRoot);
        const sentinel = await port.start({argv: [process.execPath, writer, sentinelRoot], cwd: f.workspace.canonicalPath, environment: {},
          timeoutMs: 60000, maxInputBytes: 65536, maxOutputBytes: 65536}, async id => {owned.push(id); return {launchId: id.launchId};});
        handles.push(sentinel);
        drains.push((async () => {for await (const _chunk of sentinel.output) {}})());
        await until(() => existsSync(join(sentinelRoot, 'child.ready')), 'sentinel writing');
        const wrong = {...identity, pid: sentinel.identity.pid, processGroupId: sentinel.identity.processGroupId};
        expect(await port.recoverStop!(wrong)).toEqual({confirmed: false});
        const n = size(join(sentinelRoot, 'child.writes'));
        await until(() => size(join(sentinelRoot, 'child.writes')) > n, 'sentinel unharmed');
        saveFact('sentinel-unharmed', {wrong, sentinel: sentinel.identity, before: n, after: size(join(sentinelRoot, 'child.writes'))});
        const unavailable = createCommandProcessAdapter({stopConfirmMs: 100, stopProbe: {...realStopProbe, readSupervisorRow: async () => undefined,
          signalGroup: () => {throw new Error('must_not_signal_unknown');}}});
        const unknown = await f.recover(unavailable);
        expect(unknown.evidence.taskPassed).toBe(false); expect(snapshot().leases.length).toBeGreaterThan(0);
        expect(() => f!.claimTask('t-2')).toThrow(); saveFact('unknown-keeps-lease', {unknown, snapshot: snapshot()});
        const recovered = await f.recover(); expect(recovered.evidence.taskPassed).toBe(false);
        expect(await observeCommandProcessStopped(identity)).toEqual({confirmed: true});
        expect(snapshot().leases).toHaveLength(0); saveFact('explicit-recovery', {recovered, again: await f.recover(), snapshot: snapshot()});
      } else if (scenario.group === 'lease') {
        f.advance(600001); expect(f.expireLeases()).toBeGreaterThan(0);
        const renewal = f.session.transactWrite('phase.renew-expired', () => f!.createResources().renewInTransaction(f!.identity, 1));
        expect(renewal.leases.every(lease => lease.state === 'quarantined')).toBe(true);
        expect(snapshot().leases.length).toBeGreaterThan(0);
        expect(f.session.database.prepare("SELECT id FROM workspace_leases WHERE state <> 'quarantined'").all()).toHaveLength(0);
        expect(() => f!.claimTask('t-2')).toThrow();
        const before = size(join(root, 'child.writes')); await until(() => size(join(root, 'child.writes')) > before, 'expired writer still writes');
        const resources = f.createResources();
        expect(() => f!.session.transactWrite('phase.forged', () => resources.releaseStoppedInTransaction(f!.identity, {confirmed: true}))).toThrow();
        if (scenario.id === 'lease-late-result') {
          saveFact('sqlite-owner-version', snapshot()); saveFact('competitor-blocked', {before, after: size(join(root, 'child.writes')), snapshot: snapshot()});
          await handle!.cancel(); await handle!.result;
          const verifier = createWorkResourceStopVerifier({process: port, finalize: async () => true});
          const access = createSqliteWorkResourceAccess(f.session, {workspaceAuthority: f.authority, stopVerifier: verifier});
          const token = await verifier.verify(access.readForRecovery(f.identity)); expect(token).not.toBeNull();
          f.session.transactWrite('phase.change-snapshot', () => access.quarantineRecoveredInTransaction(f!.identity));
          expect(() => f!.session.transactWrite('phase.stale-proof', () => access.releaseRecoveredStoppedInTransaction(f!.identity, token))).toThrow();
          saveFact('forged-stale-proof-rejected', snapshot());
          await f.recover(); await f.recover();
          expect(f.query('SELECT id, execution_version FROM attempts')).toEqual(historyBefore);
          expect(f.query('SELECT * FROM runtime_start_reservations')).toEqual(budgetBefore);
          saveFact('budget-history-retained', snapshot());
        } else {
          const publish = f.publisher.publishArtifact;
          let rejected = 0;
          f.publisher.publishArtifact = async () => { rejected++; throw new Error('injected_required_audit_failure'); };
          try {
            try { observations.push({auditRecovery: await f.recover()}); }
            catch (error) { observations.push({auditFailure: String(error)}); }
          } finally { f.publisher.publishArtifact = publish; }
          expect(rejected).toBeGreaterThan(0);
          expect(snapshot().leases.length).toBeGreaterThan(0);
          const verifier = createWorkResourceStopVerifier({process: port, finalize: async () => {throw new Error('injected_cleanup_failure');}});
          expect(await verifier.verify(resources.readForRecovery(f.identity))).toBeNull();
          expect(snapshot().leases.length).toBeGreaterThan(0);
          expect(() => f!.claimTask('t-2')).toThrow();
          saveFact('unknown-keeps-lease', snapshot()); saveFact('failed-scene-retained', {root: f.box.root, snapshot: snapshot()});
        }
      } else if (scenario.group === 'git') {
        const result = await runGitRecovery(f, handle!);
        for (const fact of scenario.facts) saveFact(fact, result);
      }
    }
    expect(git(['show-ref'], f.workspace.canonicalPath)).toBe(refsBefore);
    expect(readFileSync(tracked, 'utf8')).toBe('retain tracked progress\n');
    expect(readFileSync(untracked)).toEqual(Buffer.from([0,255,1]));
    expect(f.session.database.prepare("SELECT id FROM tasks WHERE status = 'passed'").all()).toHaveLength(0);
    if (host) { const client = await connectToHost({canonicalRoot: f.box.dataRoot});
      try { observations.push({ publicHostQuery: await host.core.queryService.getWorkSession(createLocalOwnerPrincipal(), { projectId: f.projectId, attemptId: f.identity.attemptId }) }); observations.push({hostQuery: await client.getWorkSession(f.projectId, f.identity.attemptId)}); } finally {client.close();} }
  } catch (error) { failure = error; }
  finally {
    // Keep evidence outside the resource root. No deletion or PID-only group killing in finally.
    for (const identity of owned) {
      try { const stopped = await createCommandProcessAdapter({stopConfirmMs: 2000}).recoverStop!(identity);
        observations.push({cleanupIdentity: identity, stopped}); if (!stopped.confirmed) throw new Error('cleanup_stop_unknown');
      } catch (error) {failure ??= error;}
    }
    try {
      const rows = await processRows();
      const remaining = rows.filter(row => owned.some(identity => row.processGroupId === identity.processGroupId));
      observations.push({finalMemberCensus: remaining});
      if (remaining.length) throw new Error('cleanup_members_remaining');
    } catch (error) {failure ??= error;}
    try { await bounded(Promise.all(drains)); } catch (error) {failure ??= error;}
    if (childHost && childHost.exitCode === null && childHost.signalCode === null) {
      try {
        const row = (await processRows()).find(row => row.pid === childHostIdentity?.pid);
        if (!row || row.startTime !== childHostIdentity?.startTime) throw new Error('host_cleanup_identity_unknown');
        const ended = new Promise<void>(resolve => childHost!.once('exit', () => resolve()));
        childHost.kill('SIGTERM'); await bounded(ended);
      } catch (error) { failure ??= error; }
    }
    try { if (host) await bounded(host.close()); } catch (error) { failure ??= error; }
    if (f) {
      try {const bytes = f.session.database.serialize(); writeFileSync(join(evidenceRoot, 'state.sqlite'), bytes, {mode: 0o600});
        observations.push({database: 'state.sqlite', sha256: hash(bytes), snapshot: f.snapshot()});
      } catch (error) {failure ??= error;}
      f.session.close();
    }
    if (failure === undefined) cleanup = 'confirmed';
    const envelope = {scenario: scenario.id, sha: git(['rev-parse', 'HEAD'], process.cwd()).trim(), node: process.version,
      platform: process.platform, runtime: 'script', authorizationDigest: hash(JSON.stringify(f?.claimed.inputSnapshot ?? {scenario: scenario.id, authorization: 'not_prepared'})), cleanup, evidence: facts};
    let status = 'failed';
    if (failure === undefined) {try { aggregateRecoveryEvidence(envelope); status = 'passed'; } catch (error) {failure = error;} }
    writeFileSync(join(evidenceRoot, 'report.json'), JSON.stringify({...envelope, status, observations, retainedRoot,
      error: failure === undefined ? null : String(failure)}, null, 2), {mode: 0o600});
    process.stdout.write(`P09-8 F010 evidence: ${join(evidenceRoot, 'report.json')}\n`);
  }
  if (failure !== undefined) throw failure;
}
