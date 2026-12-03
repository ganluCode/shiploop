/** Phase-only real assembly. Never imported by t011's local checks. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { createServer, type Server, type Socket } from 'node:net';
import { fixture } from '../p03-6/stopping-fixture.ts';
import { BINDING_NOW } from '../p03-6/input-binding-fixture.ts';
import { processRows, until } from '../process-matrix.ts';
import { git } from '../git-repo.ts';
import { createCommandProcessAdapter } from '../../../packages/core/src/adapters/process/command-process.ts';
import { createFakeRuntime, createFakeRuntimeGate, fakeRuntimeCorrelationToken } from '../../../packages/core/src/adapters/fake-runtime.ts';
import { createLegacyHarnessBridge } from '../../../packages/core/src/application/legacy-harness-bridge.ts';
import { createRuntimeExecutionService } from '../../../packages/core/src/application/runtime-execution.ts';
import { createStaticRuntimeRegistry } from '../../../packages/core/src/ports/runtime-registry.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../packages/core/src/ports/runtime-capabilities.ts';
import { createSqliteWorkStartupRecoveryStore } from '../../../packages/core/src/adapters/sqlite/work-startup-recovery.ts';
import { startHost, connectToHost, type RunningHost, type HostClient } from '../../../packages/host/src/index.ts';
import type { HarnessCapabilities } from '../../../packages/core/src/ports/harness-runtime.ts';
import type { HarnessExecutionScope } from '../../../packages/core/src/application/harness-execution.ts';
import type { CommandProcessHandle, CommandProcessIdentity } from '../../../packages/core/src/ports/command-process.ts';
import type { RuntimeExecutionRequest, RuntimeExecutionResult, RuntimeHandle } from '../../../packages/core/src/ports/runtime-execution.ts';
import { assertCleanup, assertFenced, assertSingleDelivery, assertUnknownStop, createFaultBarrier, initialFaultReport,
  type FaultScenario, type FencedSnapshot } from './scenarios.ts';

const providers = [{ providerId: 'test-provider', models: ['fake-model'] }];
const catalog = createStaticRuntimeCapabilityCatalog([{ runtimeId: 'fake', providers, contractVersion: 2,
  permissionGrants: [], isolationModes: ['trusted_project'] }]);
const capabilities: HarnessCapabilities = { initialInput: 'supported', cancel: 'supported', stop: 'supported', usage: 'supported',
  permissions: {}, isolation: { trusted_project: 'supported' }, recovery: { conversation: 'unsupported', checkpoint: 'unsupported' } };
const writer = fileURLToPath(new URL('./writer.mjs', import.meta.url));
const countLines = (path: string) => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).length : 0;
const size = (path: string) => existsSync(path) ? statSync(path).size : 0;
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
function signal() {
  let release!: () => void; const value = new Promise<void>(resolve => { release = resolve; });
  return { release, get promise() {
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([value, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('signal_timeout')), 10_000); })])
      .finally(() => clearTimeout(timer));
  } };
}

/** No fake cancellation/exit observation is admitted as final cleanup evidence. */
export async function runFaultScenario(scenario: FaultScenario): Promise<string> {
  const report = { ...initialFaultReport(scenario.id), node: process.version, platform: process.platform,
    testSha: git(['rev-parse', 'HEAD'], process.cwd()).trim(), scenario, error: null as string | null,
    retainedRoot: null as string | null };
  const evidenceRoot = mkdtempSync(join(tmpdir(), `shiploop-harness-${scenario.id}-evidence-`));
  const save = () => writeFileSync(join(evidenceRoot, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  save(); // not_run until the real scenario and independent cleanup both pass.
  const enteredStart = signal(), enteredSend = signal(), partialSeen = signal(), controlReady = signal(), controlLost = signal();
  const servers: Server[] = [], sockets: Socket[] = [];
  const duplicate = scenario.id === 'duplicate-start-send';
  const startBarrier = createFaultBarrier(duplicate ? ['first', 'replay'] : ['first'], 15_000);
  const sendBarrier = createFaultBarrier(duplicate ? ['first', 'replay'] : ['first'], 15_000);
  const finish = createFakeRuntimeGate(), lateEvent = createFakeRuntimeGate();
  const port = createCommandProcessAdapter({ stopGraceMs: 100, stopConfirmMs: 2_000 });
  const owned: CommandProcessHandle[] = [], identities: CommandProcessIdentity[] = [], drains: Promise<void>[] = [], memory: RuntimeHandle[] = [];
  let scope!: HarnessExecutionScope, request!: RuntimeExecutionRequest;
  let root = '', starts = 0, deliveries = 0;
  let host: RunningHost | undefined, client: HostClient | undefined;
  let failure: unknown, independentlyConfirmed = false, hostClosed = true, clientClosed = true, databaseClosed = false;
  const f = await fixture({}, {}, (binding, deps) => {
    root = join(binding.workspace.canonicalPath, '.harness-fault'); mkdirSync(root);
    const fake = createFakeRuntime({ providers, workspaceRoots: { 'workspace-root': binding.box.root },
      script: { schemaVersion: 1, steps: [{ op: 'message', role: 'assistant', text: 'partial-before-fault' },
        { op: 'usage', inputTokens: 5, outputTokens: 2, costUsdMicros: null },
        { op: 'await_gate', name: 'late-event' }, { op: 'message', role: 'assistant', text: 'late-generation-message' }],
        lifecycle: { result: { gate: 'finish' } },
        result: { terminal: 'completed', reason: null, exitCode: 0, signal: null, durationMs: 1,
          usage: { inputTokens: 5, outputTokens: 2, costUsdMicros: null } } }, gates: { finish, 'late-event': lateEvent } });
    const source = { async start(req: RuntimeExecutionRequest): Promise<RuntimeHandle> {
      starts++; deliveries++;
      const prompt = await binding.verifier.readVerifiedContent(binding.projectId, req.prompt.artifactId);
      expect(createHash('sha256').update(prompt.content).digest('hex')).toBe(req.prompt.contentHash);
      const server = createServer(socket => {
        sockets.push(socket);
        socket.once('data', bytes => { if (bytes.toString() === 'runner-ready\n') controlReady.release(); });
        socket.once('close', () => { report.evidence.push({ controlChannel: 'closed' }); controlLost.release(); });
        socket.on('error', () => {});
      });
      servers.push(server);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('control_endpoint_missing');
      writeFileSync(join(root, 'control-endpoint.json'), JSON.stringify({ port: address.port }));
      const processHandle = await port.start({ argv: [process.execPath, writer, root, scenario.id],
        cwd: binding.workspace.canonicalPath, environment: {}, stdin: prompt.content,
        timeoutMs: scenario.id === 'timeout' ? 2_000 : 30_000, maxInputBytes: 65_536, maxOutputBytes: 65_536 }, async identity => {
        identities.push(identity); // Keep identities even if durable confirmation/start fails.
        if (req.identity.purpose !== 'work') throw new Error('work_required');
        binding.session.transactWrite('test.harness.confirm', () => binding.createResources().confirmLaunchInTransaction({
          projectId: req.projectId, attemptId: req.identity.purpose === 'work' ? req.identity.attemptId : '',
          owner: req.owner.principalId, hostInstanceId: req.owner.hostInstanceId, executionVersion: req.executionVersion }, identity));
        return { launchId: identity.launchId };
      });
      owned.push(processHandle);
      const drain = (async () => { for await (const _chunk of processHandle.output) { /* adapter bounds output */ } })();
      void drain.catch(() => {}); drains.push(drain);
      await controlReady.promise;
      await until(() => size(join(root, 'child.writes')) > 0, 'supervised child writing');
      const waiting = sendBarrier.arrive('first'); enteredSend.release();
      if (!duplicate) sendBarrier.release(); await waiting;
      const handle = await fake.adapter.start(req); memory.push(handle);
      const result = (async (): Promise<RuntimeExecutionResult> => {
        const raw = await handle.result as RuntimeExecutionResult;
        if (scenario.id === 'control-loss') {
          await controlLost.promise;
          return { ...raw, terminal: 'failed', reason: 'control_channel_lost', exitCode: null, signal: null };
        }
        if (scenario.id === 'timeout') {
          const actual = await processHandle.result; expect(actual.reason).toBe('timed_out');
          report.evidence.push({ processResult: actual });
          return { ...raw, terminal: 'timed_out', reason: 'tool_timeout', exitCode: actual.exitCode, signal: actual.signal };
        }
        if (scenario.id === 'nonzero-exit' || scenario.id === 'runner-crash') {
          const pid = Number(readFileSync(join(root, 'parent.pid'), 'utf8'));
          await until(async () => !(await processRows()).some(row => row.pid === pid), 'runner exit');
          return { ...raw, terminal: 'failed', reason: scenario.id, exitCode: scenario.id === 'nonzero-exit' ? 7 : null,
            signal: scenario.id === 'runner-crash' ? 'SIGKILL' : null };
        }
        return raw;
      })();
      const stopped = result.then(async () => {
        if (scenario.group === 'delivery') {
          await processHandle.cancel();
          return { schemaVersion: 1, confirmed: (await port.recoverStop!(processHandle.identity)).confirmed,
            checkedAtUtc: new Date().toISOString(), detail: null };
        }
        return { schemaVersion: 1, confirmed: false, checkedAtUtc: new Date().toISOString(), detail: scenario.id };
      });
      return { ...handle, result, stopped, cancel: async () => {
        // Fault injection drops control only inside this temporary assembly.
        if (scenario.group !== 'delivery') return { accepted: false, reason: 'control_channel_lost' };
        return handle.cancel();
      }, events: (async function* () { for await (const event of handle.events) {
        yield event;
        if ((event as { sequence: number }).sequence === 2) partialSeen.release();
      } })() };
    } };
    const bridge = createLegacyHarnessBridge({ source, capabilities });
    const adapter = { prepare: async (req: RuntimeExecutionRequest) => { request = req; return bridge.adapter.prepare(req); },
      start: async (prepared: Parameters<typeof bridge.adapter.start>[0]) => {
        const waiting = startBarrier.arrive('first'); enteredStart.release();
        if (!duplicate) startBarrier.release(); await waiting;
        return bridge.adapter.start(prepared);
      } };
    const descriptor = { ...fake.descriptor, contractVersion: 2 as const, permissionGrants: [], isolationModes: ['trusted_project'] };
    const runtime = createRuntimeExecutionService({ configuration: catalog,
      registry: createStaticRuntimeRegistry([{ descriptor, adapter, capabilities }], catalog) });
    scope = runtime.createHarnessScope({ runtimeId: 'fake', adapter, capabilities, maxExecutions: 1 });
    Object.assign(deps, { runtime: { prepare: runtime.prepare, async start(req: RuntimeExecutionRequest) {
      const session = await scope.start(req); const delivery = session.send();
      const result = Promise.all([delivery, session.result]).then(([, result]) => result); void result.catch(() => {});
      return { ...session, result };
    } }, eventIdentityPrefix: (req: RuntimeExecutionRequest) => `evt.${fakeRuntimeCorrelationToken(req)}.`,
      shutdownSafeProbe: async () => {
        const rows = await processRows(); return owned.every(h => !rows.some(row => row.processGroupId === h.identity.processGroupId));
      } });
    Object.assign(deps.supervision!, { stopWaitMs: 200, drainWaitMs: 200 });
  }, 't-1', { confirmProjectProfile: true, secondTask: true, secondTaskDependsOnFirst: true });
  const scalar = (sql: string) => (f.query(sql) as { n: number }).n;
  const budget = () => scalar('SELECT runtime_starts AS n FROM execution_batches');
  const leases = () => (f.session.database.prepare('SELECT state FROM workspace_leases ORDER BY resource_key').all() as { state: string }[]).map(r => r.state);
  const snapshot = (): FencedSnapshot => ({ taskVersion: scalar("SELECT execution_version AS n FROM tasks WHERE id = 't-1'"),
    attempt: (f.query('SELECT status FROM attempts WHERE id = ?', f.identity.attemptId) as { status: string }).status,
    task: (f.query("SELECT status FROM tasks WHERE id = 't-1'") as { status: string }).status,
    sessions: scalar('SELECT count(*) AS n FROM sessions'), settlements: scalar('SELECT count(*) AS n FROM sessions WHERE result_ref IS NOT NULL'),
    runtimeStarts: budget(), leases: leases(), passedTasks: (f.session.database.prepare("SELECT id FROM tasks WHERE status = 'passed' ORDER BY id").all() as { id: string }[]).map(r => r.id) });
  const gitFacts = () => ({ head: git(['rev-parse', 'HEAD'], f.workspace.canonicalPath), refs: git(['show-ref'], f.workspace.canonicalPath),
    index: git(['ls-files', '--stage'], f.workspace.canonicalPath), tracked: git(['diff', 'HEAD', '--'], f.workspace.canonicalPath) });
  const beforeGit = gitFacts(), beforeBudget = budget();
  const allowExitReport = async (handle: CommandProcessHandle) => {
    if ((scenario.id === 'nonzero-exit' || scenario.id === 'runner-crash') && existsSync(join(root, 'trigger'))) {
      // Let the surviving child exit before cancelling the supervisor, so its real
      // parent exit code/signal can flush through the existing result protocol.
      writeFileSync(join(root, 'stop-child'), 'release-owned-child');
      await until(() => handle.query().state === 'stopped', 'supervisor flushed actual parent exit');
    }
  };
  try {
    const first = f.start(); void first.catch(() => {});
    await enteredStart.promise;
    if (duplicate) {
      const replay = scope.start(request);
      const waiting = startBarrier.arrive('replay'); await startBarrier.ready; startBarrier.release(); await waiting;
      expect(await replay).toBe(await scope.start(request));
    }
    const started = await first;
    await enteredSend.promise;
    if (duplicate) {
      const replaySend = scope.send(request);
      const waiting = sendBarrier.arrive('replay'); await sendBarrier.ready; sendBarrier.release(); await waiting;
      await replaySend;
    }
    await partialSeen.promise;
    report.evidence.push({ stage: 'partial', snapshot: snapshot(), processIdentities: owned.map(h => h.identity),
      promptHash: request.prompt.contentHash });
    if (scenario.id === 'late-generation') {
      const targets = createSqliteWorkStartupRecoveryStore(f.session, { nowUtcMs: () => BINDING_NOW }).fence().targets;
      expect(targets.some(target => target.attemptId === f.identity.attemptId)).toBe(true);
      const before = snapshot(), sessionBefore = f.query('SELECT * FROM sessions'), attemptBefore = f.query('SELECT * FROM attempts WHERE id = ?', f.identity.attemptId);
      lateEvent.release(); finish.release();
      expect(await started.context.completion).toMatchObject({ persisted: false, error: 'stale_execution_identity' });
      assertFenced(request.executionVersion, before, snapshot());
      expect(f.query('SELECT * FROM sessions')).toEqual(sessionBefore);
      expect(f.query('SELECT * FROM attempts WHERE id = ?', f.identity.attemptId)).toEqual(attemptBefore);
      report.evidence.push({ stage: 'late-facts', before, after: snapshot() });
    } else {
      if (scenario.id === 'cancel-complete') {
        const race = createFaultBarrier(['cancel', 'complete'], 5_000);
        try {
          const cancel = race.arrive('cancel').then(() => f.service.cancel(f.identity));
          const complete = race.arrive('complete').then(() => { lateEvent.release(); finish.release(); });
          await race.ready; race.release(); await Promise.all([cancel, complete]);
        } finally { race.dispose(); }
      } else {
        writeFileSync(join(root, 'trigger'), scenario.id);
        if (scenario.id === 'control-loss') await until(() => existsSync(join(root, 'channel-closed')), 'real runner output channel closed');
        lateEvent.release(); finish.release();
      }
      const completion = await started.context.completion;
      if (!completion) throw new Error('completion_missing');
      report.evidence.push({ stage: 'completion', completion, snapshot: snapshot() });
      expect(completion.persisted).toBe(true);
      const session = f.query('SELECT result_ref FROM sessions') as { result_ref: string };
      const settlement = await f.readArtifact(session.result_ref);
      report.evidence.push({ settlement });
      expect(settlement.execution.result.usage).toMatchObject({ inputTokens: 5, outputTokens: 2 });
      expect(snapshot().task).not.toBe('passed');
      if (scenario.group === 'delivery') {
        expect(readFileSync(join(root, 'deliveries.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)))
          .toEqual([{ hash: request.prompt.contentHash }]);
        assertSingleDelivery({ processStarts: new Set(identities.map(identity => identity.launchId)).size, inputDeliveries: deliveries, fileDeliveries: countLines(join(root, 'deliveries.jsonl')),
          runtimeStartsBefore: beforeBudget, runtimeStartsAfter: budget(), reservations: scalar('SELECT count(*) AS n FROM runtime_start_reservations'),
          sessions: snapshot().sessions, settlements: snapshot().settlements, usageBefore: 7,
          usageAfter: settlement.execution.result.usage.inputTokens + settlement.execution.result.usage.outputTokens });
        await expect(f.start()).rejects.toThrow();
        expect(starts).toBe(1); expect(snapshot().settlements).toBe(1);
      } else {
        const before = size(join(root, 'child.writes')), attempts = scalar('SELECT count(*) AS n FROM attempts'), startsBefore = budget();
        if (scenario.id !== 'timeout') await until(() => size(join(root, 'child.writes')) > before, 'child still writing after result/runner exit');
        await expect(f.start()).rejects.toThrow();
        expect(() => f.claimTask('t-2')).toThrow();
        assertUnknownStop({ confirmed: completion.stopConfirmed, writerBefore: before, writerAfter: size(join(root, 'child.writes')),
          leases: leases(), attemptsBefore: attempts, attemptsAfter: scalar('SELECT count(*) AS n FROM attempts'), startsBefore, startsAfter: budget() });
        expect(starts).toBe(1);
      }
    }
    expect(gitFacts()).toEqual(beforeGit);
    expect(git(['ls-files', '--others', '--exclude-standard'], f.workspace.canonicalPath).trim().split('\n').filter(Boolean)
      .every(path => path.startsWith('.harness-fault/'))).toBe(true);
    // Host restart uses a NEW registration and process-local scope. Any launch is a failure.
    if (scenario.group !== 'delivery') {
      for (const handle of owned) {
        await allowExitReport(handle);
        await handle.cancel(); const stop = await port.recoverStop!(handle.identity); expect(stop.confirmed).toBe(true);
        report.evidence.push({ stage: 'before-persistent-recovery', identity: handle.identity, independentStop: stop });
      }
      const oldOwnerClose = await f.service.close();
      report.evidence.push({ stage: 'old-owner-close', result: oldOwnerClose });
      // A fenced owner cannot finalize a newer generation; the new Host below
      // independently verifies stopped resources before recovering that state.
      expect(oldOwnerClose.closed).toBe(scenario.id !== 'late-generation');
      const durableBudget = budget(), durableDeliveries = countLines(join(root, 'deliveries.jsonl')),
        durableAttempts = scalar('SELECT count(*) AS n FROM attempts'), passedTasks = snapshot().passedTasks;
      for (let restart = 0; restart < (scenario.id === 'host-restart' ? 2 : 1); restart++) {
        hostClosed = false;
        host = await startHost({ dataRoot: f.box.dataRoot, capabilityCatalog: catalog, env: {}, workRuntimeFactory: () => {
          const forbidden = { ...capabilities };
          return { entries: [{ descriptor: { schemaVersion: 1, runtimeId: 'fake', contractVersion: 2, adapterVersion: 'phase-restart',
            providers, permissionGrants: [], isolationModes: ['trusted_project'] }, capabilities: forbidden,
            adapter: { prepare: async () => { throw new Error('unexpected_prompt_replay'); }, start: async () => { starts++; throw new Error('unexpected_launch'); } } }],
            eventIdentityPrefix: () => 'evt.restart.' };
        } });
        clientClosed = false; client = await connectToHost({ canonicalRoot: f.box.dataRoot });
        await host.core.workExecution.scan();
        report.evidence.push({ restart, hostQuery: await client.getWorkSession(f.projectId, f.identity.attemptId), snapshot: snapshot() });
        expect(budget()).toBe(durableBudget); expect(countLines(join(root, 'deliveries.jsonl'))).toBe(durableDeliveries); expect(starts).toBe(1);
        expect(scalar('SELECT count(*) AS n FROM attempts')).toBe(durableAttempts); expect(snapshot().passedTasks).toEqual(passedTasks);
        client.close(); client = undefined; clientClosed = true;
        expect((await host.core.workExecution.close()).closed).toBe(true);
        await host.close(); host = undefined; hostClosed = true;
      }
    }
  } catch (error) { failure = error; report.error = String(error); }
  finally {
    // Snapshot failed/partial facts before cleanup; never clear budgets, leases or Task state.
    try {
      const bytes = f.session.database.serialize(); writeFileSync(join(evidenceRoot, 'state.sqlite'), bytes, { mode: 0o600 });
      report.evidence.push({ database: 'state.sqlite', sha256: createHash('sha256').update(bytes).digest('hex'), snapshot: snapshot(), git: gitFacts() });
    } catch (error) { failure ??= error; }
    startBarrier.dispose(); sendBarrier.dispose(); lateEvent.release(); finish.release();
    const cleanupErrors: unknown[] = [];
    for (const identity of identities) {
      try {
        const handle = owned.find(handle => handle.identity.launchId === identity.launchId);
        if (handle) { try { await allowExitReport(handle); } catch (error) { cleanupErrors.push(error); } }
        await handle?.cancel(); const stop = await port.recoverStop!(identity);
        report.evidence.push({ independentStop: stop, identity });
        if (!stop.confirmed) throw new Error('owned_group_not_stopped');
        if (handle) {
          const actual = await handle.result;
          report.evidence.push({ actualProcessExit: actual });
          if (scenario.id === 'nonzero-exit') expect(actual.exitCode).toBe(7);
          if (scenario.id === 'runner-crash') expect(actual.signal).toBe('SIGKILL');
        }
      } catch (error) { cleanupErrors.push(error); }
    }
    for (const socket of sockets) socket.destroy();
    for (const server of servers) {
      try { if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
      catch (error) { cleanupErrors.push(error); }
    }
    try {
      const rows = await processRows();
      independentlyConfirmed = identities.length > 0 && cleanupErrors.length === 0
        && identities.every(identity => !rows.some(row => row.processGroupId === identity.processGroupId));
      const before = size(join(root, 'child.writes')); await delay(100); const after = size(join(root, 'child.writes'));
      for (const name of ['parent.writes', 'child.writes', 'parent.pid', 'child.pid', 'deliveries.jsonl'])
        if (existsSync(join(root, name))) writeFileSync(join(evidenceRoot, name), readFileSync(join(root, name)), { mode: 0o600 });
      for (const handle of memory) await handle.cancel();
      await Promise.all(drains);
      const close = await f.service.close(); expect(close.closed).toBe(scenario.id !== 'late-generation');
      if (client) { client.close(); clientClosed = true; }
      if (host) { expect((await host.core.workExecution.close()).closed).toBe(true); await host.close(); hostClosed = true; }
      f.session.close(); databaseClosed = true;
      assertCleanup({ independentlyConfirmed, groupMembers: rows.filter(row => identities.some(identity => row.processGroupId === identity.processGroupId)).map(row => row.pid),
        writerBefore: before, writerAfter: after, hostClosed, databaseClosed, clientClosed });
      report.cleanup = 'confirmed';
    } catch (error) { cleanupErrors.push(error); }
    // Every closer is attempted even when an earlier close/probe failed.
    try { client?.close(); } catch (error) { cleanupErrors.push(error); }
    try { if (host && !hostClosed) await host.close(); } catch (error) { cleanupErrors.push(error); }
    try { f.session.close(); } catch (error) { cleanupErrors.push(error); }
    if (cleanupErrors.length) { report.cleanup = 'unknown'; failure ??= new AggregateError(cleanupErrors, 'fault cleanup failed'); }
    // Retain the entire temporary root on failure, including artifacts and SQLite/WAL.
    // The DB was already captured and closed above; do not invoke the old fixture's
    // optional live-DB evidence hook after closing it.
    if (failure === undefined) {
      try { f.box.cleanup(); } catch (error) { failure = error; report.cleanup = 'unknown'; }
    }
    report.status = failure === undefined ? 'passed' : 'failed';
    report.error ??= failure === undefined ? null : String(failure);
    if (failure !== undefined) report.retainedRoot = f.box.root;
    save(); process.stdout.write(`Harness fault evidence: ${join(evidenceRoot, 'report.json')}\n`);
  }
  if (failure !== undefined) throw failure;
  return join(evidenceRoot, 'report.json');
}
