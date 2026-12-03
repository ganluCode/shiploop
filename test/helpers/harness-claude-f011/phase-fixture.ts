/** Phase-only: real temporary Git/SQLite, Core supervision, Claude connector and private hook.
 * Local t011 imports only scenarios/protocol/manifest validation, never this allocation path.
 */
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { fixture } from '../p03-6/stopping-fixture.ts';
import { BINDING_NOW } from '../p03-6/input-binding-fixture.ts';
import { processRows, until } from '../process-matrix.ts';
import { git } from '../git-repo.ts';
import { createWorkResourceStopVerifier } from '../../../packages/core/src/application/work-resource-stop.ts';
import { createCommandProcessAdapter, realStopProbe, observeCommandProcessStopped } from '../../../packages/core/src/adapters/process/command-process.ts';
import { createHarnessProcessLauncher, type HarnessProcess } from '../../../packages/core/src/adapters/process/harness-process.ts';
import { createHarnessCommandController } from '../../../packages/core/src/application/harness-commands.ts';
import { createRuntimeExecutionService } from '../../../packages/core/src/application/runtime-execution.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../packages/core/src/ports/runtime-capabilities.ts';
import { createStaticRuntimeRegistry } from '../../../packages/core/src/ports/runtime-registry.ts';
import { createSqliteWorkStartupRecoveryStore } from '../../../packages/core/src/adapters/sqlite/work-startup-recovery.ts';
import { createClaudeHarnessConnection } from '../../../packages/host/src/runtime/claude-harness-adapter.ts';
import { createClaudePreToolUse } from '../../../packages/host/src/runtime/claude-pretooluse.ts';
import { startHost, connectToHost } from '../../../packages/host/src/index.ts';
import type { CommandProcessIdentity } from '../../../packages/core/src/ports/command-process.ts';
import type { RuntimeExecutionRequest, RuntimeEventPayload } from '../../../packages/core/src/ports/runtime-execution.ts';
import { assertReplay, assertFault, assertIsolation, type ClaudeFaultScenario } from './scenarios.ts';
import { runRecoveryBoundary } from './recovery-phase.ts';
const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const size = (path: string) => existsSync(path) ? statSync(path).size : 0;
const providers = [{ providerId: 'test-provider', models: ['fake-model'] }];
const catalog = createStaticRuntimeCapabilityCatalog([{ runtimeId: 'fake', providers }]);
const descriptor = { schemaVersion: 1 as const, runtimeId: 'fake', contractVersion: 1 as const, adapterVersion: 'claude-phase-f011', providers, permissionGrants: [], isolationModes: ['trusted_project'] };
const unknownModes = ['result-tool-alive', 'identity-probe-failed', 'resource-verification-failed'];
const faultReasons: Record<string, string> = {
  timeout: 'claude_timeout', 'duplicate-cancel': 'claude_cancelled', 'nonzero-exit': 'claude_process_unknown_exit',
  'cli-crash': 'claude_abnormal_signal', 'hook-disconnected': 'claude_hook_disconnected',
  'hook-malformed': 'claude_hook_parse_failed', 'output-truncated': 'claude_truncated_record',
};

export async function runClaudeFaultPhase(scenario: ClaudeFaultScenario): Promise<string> {
  if (globalThis.process.platform !== 'darwin') throw Error('requires_macos');
  if (scenario.group === 'recovery') return runRecoveryBoundary(scenario);
  const id = scenario.id;
  let root = '', evidenceRoot = '', manifestPath = '', cwd = '';
  let currentPolicy = true, bindingCurrent = true, probeAvailable = true, cleanup = false;
  let process: HarnessProcess | undefined, identity: CommandProcessIdentity | undefined;
  let connection: Awaited<ReturnType<typeof createClaudeHarnessConnection>> | undefined;
  let host: Awaited<ReturnType<typeof startHost>> | undefined, client: Awaited<ReturnType<typeof connectToHost>> | undefined;
  let failure: unknown;
  const audit: RuntimeEventPayload[] = [], observations: unknown[] = [];
  const token = randomBytes(32).toString('hex');
  const server = createServer();
  const report: Record<string, unknown> = { scenario: id, group: scenario.group, status: 'not_run', cleanup: 'not_run',
    protocol: 'claude-fake-v1', nativeClaude: 'not_run', node: globalThis.process.version, platform: globalThis.process.platform,
    commit: git(['rev-parse', 'HEAD'], globalThis.process.cwd()).trim(), route: 'Core fake strategy slot with production Claude connector; no native Claude recovery' };
  const port = createCommandProcessAdapter({ stopGraceMs: 100, stopConfirmMs: 1000, stopProbe: {
    ...realStopProbe, readSupervisorRow: async (...args) => probeAvailable ? realStopProbe.readSupervisorRow(...args) : undefined,
  } });
  const f = await fixture({}, {}, (binding, deps) => {
    cwd = binding.workspace.canonicalPath;
    root = join(cwd, '.claude-fault'); mkdirSync(root, { mode: 0o700 });
    evidenceRoot = join(binding.box.root, 'claude-f011-evidence'); mkdirSync(evidenceRoot, { mode: 0o700 });
    // Hook command serialization supports only exact unquoted argv. Keep the
    // trusted manifest argument free of the workspace's deliberate Unicode/spaces.
    manifestPath = join(binding.box.root, 'claude-manifest.json');
    writeFileSync(join(root, 'AGENTS.md'), 'approved phase project rules\n');
    const executable = realpathSync(globalThis.process.execPath), executableIdentity = sha(readFileSync(executable));
    const prefix = (request: RuntimeExecutionRequest) => `claude.${request.invocationId}`;
    const runtime = createRuntimeExecutionService({ configuration: catalog, registry: createStaticRuntimeRegistry([{ descriptor,
      adapter: { async start(original: RuntimeExecutionRequest) {
        const work = original.identity; if (work.purpose !== 'work') throw Error('work_required');
        const resourceIdentity = { projectId: original.projectId, attemptId: work.attemptId, owner: original.owner.principalId,
          hostInstanceId: original.owner.hostInstanceId, executionVersion: original.executionVersion };
        const prompt = await binding.verifier.readVerifiedContent(binding.projectId, original.prompt.artifactId);
        writeFileSync(join(root, 'prompt.txt'), prompt.content, { mode: 0o600 });
        const request: RuntimeExecutionRequest = { ...original, workAccess: { schemaVersion: 1, projectId: original.projectId,
          runId: work.runId, taskId: work.taskId, attemptId: work.attemptId, invocationId: original.invocationId,
          executionVersion: original.executionVersion, owner: original.owner, strategy: original.strategy, permissions: original.permissions,
          grantId: '11111111-1111-4111-8111-111111111111', policyDigest: sha('phase-policy'),
          authentication: { status: 'ready', digest: sha('phase-auth'), kind: 'local_login', sourceRef: '11111111-1111-4111-8111-111111111111' },
          resources: { digest: sha('resources'), entries: [] } } };
        const context = { prompt: Buffer.from(prompt.content).toString(), inputManifest: '{}', cwd, environment: {}, toolEnvironment: {} };
        const beforeTool = async () => {
          if (!bindingCurrent) throw Error('workspace_binding_changed');
          if (!currentPolicy) throw Error('permission_revoked');
          const snapshot = binding.createResources().read(resourceIdentity);
          if (snapshot.leases.length !== 3 || snapshot.leases.some(lease => lease.state !== 'held')) throw Error('lease_lost');
          await binding.authority.verify(binding.workspace.binding, cwd);
          return context;
        };
        const allowed = [{ executable, argv: [cli, manifestPath, 'tool'] }];
        const controller = createHarnessCommandController({ request, cwd,
          policy: { policyDigest: request.workAccess!.policyDigest, rules: allowed.map(a => ({ ...a, executableIdentity, approval: false })), protectedRoots: [binding.box.dataRoot] },
          beforeTool, inspectExecutable: async path => ({ path: realpathSync(path), identity: sha(readFileSync(path)) }), inspectPaths: async () => [], timeoutMs: 2000 });
        const caps = { versionVerified: true, sandbox: false, commandInterception: true, trustedHook: true, allowedCommands: true };
        let hook: ReturnType<typeof createClaudePreToolUse>;
        hook = createClaudePreToolUse({ request, cwd, controller, capabilities: caps, allowedCommands: allowed, requiredTools: ['Bash'],
          nativeSessionId: 'native-phase', timeoutMs: 2000, assertCurrent: async () => { await beforeTool(); return { configuration: hook.configuration, hookLoaded: true }; },
          publish: event => { audit.push(event); }, requestStop: () => { void connection?.stop(); } });
        server.on('request', (req, res) => { void (async () => {
          if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(403).end(); return; }
          const chunks: Buffer[] = []; let count = 0;
          for await (const chunk of req) { count += chunk.length; if (count > 65536) throw Error('hook_input_limit'); chunks.push(chunk); }
          if (existsSync(join(root, 'fault.triggered')) && id === 'hook-disconnected') { req.socket.destroy(); return; }
          if (existsSync(join(root, 'fault.triggered')) && id === 'hook-malformed') { res.end('{malformed'); return; }
          res.end(await hook.receive(Buffer.concat(chunks)));
        })().catch(() => { res.writeHead(500).end(); }); });
        await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
        const address = server.address(); if (!address || typeof address === 'string') throw Error('hook_bind_failed');
        writeFileSync(manifestPath, JSON.stringify({ protocol: 'claude-fake-v1', scenario: id, root, cwd,
          promptPath: join(root, 'prompt.txt'), projectRulesPath: join(root, 'AGENTS.md'), budgetMs: 30000,
          nativeSessionId: 'native-phase', hookPort: address.port, hookToken: token }), { mode: 0o600 });
        const launch = createHarnessProcessLauncher({ process: port, argv: [executable, cli, manifestPath], executableIdentity,
          inspectExecutable: async path => ({ path: realpathSync(path), identity: sha(readFileSync(path)) }),
          confirm: async processIdentity => {
            identity = processIdentity;
            binding.session.transactWrite('phase.confirm-claude', () => {
              const confirmed = binding.createResources().confirmLaunchInTransaction(resourceIdentity, processIdentity);
              if (!confirmed.authorized) throw Error('launch_identity_rejected');
            });
            return { launchId: processIdentity.launchId };
          } });
        connection = await createClaudeHarnessConnection({ request, context, deadline: Date.now() + 12000, eventIdentityPrefix: prefix(request),
          launch: { start: async input => {
            process = await launch.start(input);
            if (unknownModes.includes(id)) return { ...process, cancel: async () => ({ accepted: false }),
              stop: async () => ({ confirmed: false }), stopped: Promise.resolve({ confirmed: false }) };
            return process;
          } } });
        await connection.send();
        if (id === 'replay-starting') await until(() => existsSync(join(root, 'start.release')), 'Core start pending');
        return connection;
      } } }], catalog) });
    Object.assign(deps, { runtime, eventIdentityPrefix: prefix });
    Object.assign(deps.supervision!, { stopWaitMs: 300, drainWaitMs: 300, closeWaitMs: 2000 });
  }, 't-1', { confirmProjectProfile: true });
  const save = (name: string, value: unknown) => {
    const body = typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n';
    const ref = join(evidenceRoot, name); writeFileSync(ref, body, { mode: 0o600 }); return { ref, sha256: sha(body) };
  };
  const rows = (sql: string) => f.session.database.prepare(sql).all();
  const scalar = (sql: string) => Number((f.query(sql) as { n: number }).n);
  const facts = () => ({ sessions: scalar('SELECT count(*) AS n FROM sessions'), starts: scalar('SELECT runtime_starts AS n FROM execution_batches'),
    reservations: scalar('SELECT count(*) AS n FROM runtime_start_reservations'), settlements: scalar('SELECT count(*) AS n FROM sessions WHERE result_ref IS NOT NULL'),
    usage: scalar("SELECT coalesce(sum(coalesce(json_extract(usage_summary, '$.inputTokens'), 0) + coalesce(json_extract(usage_summary, '$.outputTokens'), 0)), 0) AS n FROM attempts"), launches: identity ? [identity] : [] });
  const persistent = async () => {
    const bytes = f.session.database.serialize(); const ref = join(evidenceRoot, 'state.sqlite'); writeFileSync(ref, bytes, { mode: 0o600 });
    return { sqlite: { ref, sha256: sha(bytes) }, processes: save('processes.json', await processRows()),
      markers: save('launches.jsonl', existsSync(join(root, 'launches.jsonl')) ? readFileSync(join(root, 'launches.jsonl'), 'utf8') : '') };
  };
  const release = (name: string) => writeFileSync(join(root, name + '.release'), 'released');
  const arrived = (name: string) => until(() => existsSync(join(root, name + '.arrived')), `claude:${name}`);
  save('report.json', report);
  try {
    const starting = f.start({ limits: { timeoutMs: 10000, maxEvents: 1000, maxOutputBytes: 1048576 } });
    void starting.catch(() => {});
    await arrived('prepared');
    if (id === 'replay-starting') {
      const envelope = f.startEnvelope, before = facts();
      const receipt = await f.submit('execution.start', envelope.payload as Record<string, unknown>, { commandId: envelope.commandId, issuedAt: envelope.issuedAt });
      expect(receipt.status).toBe('accepted');
      assertReplay({ ...await persistent(), before, after: facts(), receiptSame: true, conflict: false });
      release('start');
    }
    if (id === 'workspace-binding-drift') bindingCurrent = false;
    if (id === 'permission-revoked') currentPolicy = false;
    if (id === 'lease-lost') { f.advance(600001); f.expireLeases(); }
    if (id === 'source-edit') writeFileSync(join(cwd, 'src/a.ts'), 'export const edited = true;\n');
    release('prepared');
    const started = await starting;
    if (['workspace-binding-drift', 'permission-revoked', 'lease-lost'].includes(id)) {
      const completion = await started.context.completion;
      expect(existsSync(join(root, 'tool.ready'))).toBe(false);
      expect(completion?.persisted).toBe(true);
      expect(rows("SELECT id FROM attempts WHERE status = 'succeeded'")).toHaveLength(0);
      observations.push({ deniedBeforeTool: true, completion, audit });
    } else {
      await arrived('tool-running');
      const tool = JSON.parse(readFileSync(join(root, 'tool.ready'), 'utf8')) as { pid: number };
      const actual = (await processRows()).find(row => row.pid === tool.pid);
      expect(actual?.processGroupId).toBe(identity!.processGroupId);
      expect(identity).toEqual(f.createResources().read(f.identity).processIdentity);
      const before = facts();
      if (scenario.group === 'replay') {
        const envelope = f.startEnvelope;
        const payload = envelope.payload as Record<string, unknown>;
        const extra = { commandId: envelope.commandId, issuedAt: envelope.issuedAt };
        const receipt = await f.submit('execution.start', payload, extra);
        if (id === 'digest-conflict') {
          const conflict = await f.submit('execution.start', { ...payload, featureIds: [] }, extra);
          expect(conflict).toMatchObject({ status: 'rejected' });
          observations.push({ conflict });
        } else {
          const concurrent = await Promise.all([f.submit('execution.start', payload, extra), f.submit('execution.start', payload, extra)]);
          expect(concurrent).toEqual([receipt, receipt]);
        }
        assertReplay({ ...await persistent(), before, after: facts(), receiptSame: true, conflict: id === 'digest-conflict' });
        release('tool-running'); release('trigger');
        await started.context.completion;
        const ended = facts();
        expect(await f.submit('execution.start', payload, extra)).toEqual(receipt);
        assertReplay({ ...await persistent(), before: ended, after: facts(), receiptSame: true, conflict: false });
        // Reopen a new Host and query/submit through its Core command service, not the adapter's map.
        if (id === 'host-restart' || id === 'receipt-lost') {
          expect((await f.service.close()).closed).toBe(true);
          host = await startHost({ dataRoot: f.box.dataRoot, capabilityCatalog: catalog, env: {}, workRuntimeFactory: () => ({ entries: [{
            descriptor: { ...descriptor, contractVersion: 2, permissionGrants: [], isolationModes: ['trusted_project'] },
            capabilities: { initialInput: 'supported', cancel: 'supported', stop: 'supported', usage: 'supported', permissions: {},
              isolation: { trusted_project: 'supported' }, recovery: { conversation: 'unsupported', checkpoint: 'unsupported' } },
            adapter: { async prepare() { throw Error('unexpected_restart_prepare'); }, async start() { throw Error('unexpected_restart_launch'); } } }], eventIdentityPrefix: () => 'claude.restart' }) });
          client = await connectToHost({ canonicalRoot: f.box.dataRoot });
          observations.push({ query: await client.getWorkSession(f.projectId, f.identity.attemptId) });
          const recovered = await host.core.commandService.submit(f.box.localOwner(), envelope as never);
          expect(recovered).toEqual(receipt);
          assertReplay({ ...await persistent(), before: ended, after: facts(), receiptSame: true, conflict: false });
        }
      } else {
        if (id === 'late-generation') {
          const fenced = createSqliteWorkStartupRecoveryStore(f.session, { nowUtcMs: () => BINDING_NOW }).fence();
          expect(fenced.targets.length).toBeGreaterThan(0);
          const beforeLate = { attempts: rows('SELECT * FROM attempts'), sessions: rows('SELECT * FROM sessions'), budget: facts() };
          release('tool-running'); release('trigger');
          expect(await started.context.completion).toMatchObject({ persisted: false, error: 'stale_execution_identity' });
          expect({ attempts: rows('SELECT * FROM attempts'), sessions: rows('SELECT * FROM sessions'), budget: facts() }).toEqual(beforeLate);
          observations.push({ fenced, beforeLate });
        } else {
          release('tool-running');
          await arrived('trigger');
          if (id === 'identity-probe-failed') probeAvailable = false;
          release('trigger');
          if (id === 'nonzero-exit' || id === 'cli-crash') {
            const native = JSON.parse(readFileSync(join(root, 'launches.jsonl'), 'utf8').trim()) as { pid: number };
            await until(async () => !(await processRows()).some(row => row.pid === native.pid), 'CLI exited, child still supervised');
            writeFileSync(join(root, 'tool.release'), 'allow actual exit facts to flush');
          }
          if (id === 'duplicate-cancel') await Promise.all([f.service.cancel(f.identity), f.service.cancel(f.identity)]);
          if (unknownModes.includes(id)) {
            await until(() => existsSync(join(root, 'fault.triggered')), 'native result returned while tool alive');
            const verifier = createWorkResourceStopVerifier({ process: port,
              observeStopped: id === 'resource-verification-failed' ? async () => { throw Error('injected_resource_verification_failure'); } : observeCommandProcessStopped,
              finalize: async () => true });
            expect(await verifier.verify(f.createResources().read(f.identity), 'observe')).toBeNull();
            if (id === 'identity-probe-failed') expect(await port.recoverStop!(identity)).toEqual({ confirmed: false });
            await f.service.cancel(f.identity);
            const baseline = size(join(root, 'tool.writes'));
            await until(() => size(join(root, 'tool.writes')) > baseline, 'tool still alive');
            await expect(f.start()).rejects.toThrow();
            const leases = rows('SELECT state FROM workspace_leases') as { state: string }[];
            const live = (await processRows()).find(row => row.pid === tool.pid); expect(live).toBeDefined();
            assertIsolation({ ...await persistent(), stopConfirmed: false, liveTool: { ...identity!, pid: live!.pid, startTime: live!.startTime },
              occupied: leases.length, quarantined: leases.filter(lease => lease.state === 'quarantined').length,
              replacementBlocked: true, workspaceExists: existsSync(cwd), recoveryControl: 'startup-reconciliation' });
            observations.push({ completion: await started.context.completion, leases });
          } else if (id === 'source-edit') {
            const completion = await started.context.completion; expect(completion?.persisted).toBe(true);
            expect(readFileSync(join(cwd, 'src/a.ts'), 'utf8')).toContain('edited');
          } else {
            const completion = await started.context.completion;
            const session = f.query('SELECT result_ref FROM sessions') as { result_ref: string };
            const settlement = await f.readArtifact(session.result_ref);
            const result = settlement.execution.result;
            observations.push({ completion, settlement, audit });
            assertFault({ ...await persistent(), expectedReason: faultReasons[id], reason: result.reason, usage: result.usage,
              watermark: result.lastEventSequence, terminal: result.terminal, stopConfirmed: completion?.stopConfirmed,
              workspaceExists: existsSync(cwd) });
          }
        }
      }
    }
    expect(rows("SELECT id FROM tasks WHERE status = 'passed'")).toHaveLength(0);
  } catch (error) { failure = error; }
  finally {
    // Capture durable occupancy BEFORE independent cleanup. Never write rows or delete locks to release it.
    try { report.persistent = await persistent(); } catch (error) { failure ??= error; }
    probeAvailable = true;
    for (const name of ['prepared', 'tool-running', 'trigger', 'start']) release(name);
    try {
      if (identity) {
        const stopped = await createCommandProcessAdapter({ stopConfirmMs: 2000 }).recoverStop!(identity);
        observations.push({ independentStop: stopped, identity });
        if (!stopped.confirmed) throw Error('cleanup_stop_unknown');
      }
      expect((await processRows()).filter(row => row.processGroupId === identity?.processGroupId)).toHaveLength(0);
      await f.service.close();
      cleanup = true;
    } catch (error) { failure ??= error; }
    try { client?.close(); } catch (error) { cleanup = false; failure ??= error; }
    try { if (host) await host.close(); } catch (error) { cleanup = false; failure ??= error; }
    try { server.closeAllConnections(); if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
    catch (error) { cleanup = false; failure ??= error; }
    // Stop confirmation alone does not release durable isolation; a fresh Host executes existing startup recovery.
    if (unknownModes.includes(id) && cleanup) {
      try {
        const recoveryHost = await startHost({ dataRoot: f.box.dataRoot, capabilityCatalog: catalog, env: {} });
        try { observations.push({ recoveryLeases: rows('SELECT * FROM workspace_leases'), attempts: rows('SELECT * FROM attempts') });
          expect(rows('SELECT * FROM workspace_leases')).toHaveLength(0); } finally { await recoveryHost.close(); }
      } catch (error) { failure ??= error; cleanup = false; }
    }
    report.cleanup = cleanup ? 'confirmed' : 'unknown'; report.status = failure === undefined && cleanup ? 'passed' : 'failed';
    report.error = failure instanceof Error ? failure.message : failure === undefined ? null : String(failure);
    report.observations = observations; report.retainedRoot = f.box.root;
    save('report.json', report);
    f.session.close(); // Retain owned evidence root even after successful cleanup.
  }
  if (failure !== undefined) throw failure;
  if (!cleanup) throw Error('cleanup_unknown');
  return join(evidenceRoot, 'report.json');
}
