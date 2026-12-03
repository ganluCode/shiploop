import { rebindTestRuntimeEntry } from '../rebind-runtime-entry.ts';
import { createHostTelemetry } from '../../../packages/host/src/runtime/host-telemetry.ts';
import { createRunTraceSink } from '../../../packages/host/src/runtime/run-trace-sink.ts';
/** Real Host child; only Runtime behavior and explicitly named fault boundaries are controlled. */
import { homedir, tmpdir } from 'node:os';
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startHost } from '../../../packages/host/src/runtime/host-startup.ts';
import type { RunningHost } from '../../../packages/host/src/runtime/host-startup.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../packages/core/src/ports/runtime-capabilities.ts';
import { validateRuntimeExecutionResult, validateRuntimeStopEvidence } from '../../../packages/core/src/ports/runtime-execution.ts';
import { createFakeWorkRuntimeFactory } from '../../../packages/core/src/adapters/testing.ts';
import { createCommandProcessAdapter } from '../../../packages/core/src/adapters/process/command-process.ts';
import { createExecutionDebug } from '../../../packages/core/src/adapters/fs/execution-debug.ts';
import { debugEvent } from '../../../packages/core/src/application/execution-debug.ts';
import type { DebugScope } from '../../../packages/core/src/ports/execution-debug.ts';
import { createOverlapBarrier } from './overlap-barrier.ts';
import { projectionFault } from './projection-fault.ts';
import { fixtureLimits, sentinels, validateFixtureConfig, type LoggingFault } from './scenario-config.ts';
import { validateRunScenario } from '../p09-2/run-scenario-config.ts';
import type { RunScenarioId } from '../p09-2/scenario-evidence.ts';
import { validateResilienceScenario, type ResilienceId } from '../p09-2/resilience-plan.ts';
import { installObservationBoundary } from '../p09-2/observation-boundary.ts';
import { openSqliteStorageSession } from '../../../packages/core/src/adapters/sqlite/session.ts';
import { createSqliteAttemptLifecycleStore } from '../../../packages/core/src/adapters/sqlite/attempt-lifecycle-store.ts';

const config = JSON.parse(process.argv[2]) as { dataRoot: string; fault: LoggingFault; group: string; commit: string; node: string;
  runScenario?: RunScenarioId; resilience?: ResilienceId; restarting?: boolean; traceCollectorUrl?: string };
const resilience = config.resilience ? validateResilienceScenario(config.resilience) : undefined;
const boundary = resilience && !config.restarting ? installObservationBoundary(config.dataRoot, resilience) : undefined;
const runScenario = config.runScenario ? validateRunScenario(config.runScenario) : undefined;
const deliveries: { deliveryId: string; attempt: number }[] = [];
validateFixtureConfig(config);
if (config.node !== process.version) throw new Error('fixture_node_identity_mismatch');
const send = (value: object) => { if (process.connected) process.send?.(value); };
const providers = [{ providerId: 'p09-provider', models: ['p09-script'] }];
const starts: DebugScope[] = [];
const stops: { scope: DebugScope; confirmed: boolean; checkedAtUtc: string | null }[] = [];
const faults: { boundary: string; observed: boolean; code: string }[] = [];
let host: RunningHost;
let closing = false;
let rpc = Promise.resolve();
const runtimeGates = new Map<string, () => void>();
const runtimeTrace: { phase: 'ready' | 'released' | 'stopped'; scope: DebugScope; confirmed?: boolean }[] = [];
const gitLocks: { operationId: string; phase: 'waiting' | 'held' | 'released' }[] = [];
let holdGit = false, releaseGit: (() => void) | undefined;
const stderrWrite = process.stderr.write.bind(process.stderr);
const operationalDir = join(config.dataRoot, 'logs', 'operational');
mkdirSync(operationalDir, { recursive: true });
const operationalPath = join(operationalDir, 'host.jsonl');
let operationalBytes = 0;
let rejectWrite = false;
// Real operational logger destination. A single controlled failure never writes error text.
process.stderr.write = ((chunk: unknown, encoding?: unknown, callback?: unknown) => {
  if (rejectWrite) {
    rejectWrite = false;
    const done = typeof encoding === 'function' ? encoding : typeof callback === 'function' ? callback : undefined;
    faults.push({ boundary: config.fault, observed: true, code: 'log_write_failed' });
    if (done) queueMicrotask(() => done(new Error('controlled_log_failure')));
    return false;
  }
  const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
  operationalBytes += bytes.length;
  if (operationalBytes > fixtureLimits.maxFileBytes) throw new Error('host_diagnostic_bound_exceeded');
  appendFileSync(operationalPath, bytes);
  return stderrWrite(chunk as string, encoding as BufferEncoding, callback as (() => void) | undefined);
}) as typeof process.stderr.write;

async function fileFault(scope: DebugScope, rotation: boolean) {
  // Separate instance of the production writer, same managed layout. It is fully
  // drained before the Host reads or writes again; no concurrent file owners.
  await host.core.executionDebug.flush();
  const writer = createExecutionDebug({ dataRoot: config.dataRoot, maxFileBytes: fixtureLimits.rotationBytes, maxFiles: 3 });
  await writer.configure({ enabled: true });
  const base = join(config.dataRoot, 'logs', 'debug', `${scope.batchId}.jsonl`);
  mkdirSync(join(config.dataRoot, 'logs', 'debug'), { recursive: true });
  const blocked = rotation ? base + '.2' : base;
  if (existsSync(base)) rmSync(base);
  if (rotation) writeFileSync(base, ' '.repeat(fixtureLimits.rotationBytes));
  mkdirSync(blocked);
  try {
    writer.run(scope, () => debugEvent('fixture.fault', { status: 'ready' }));
    // In the close variant the queued write fails while close drains it.
    if (config.fault === 'close') await writer.close(); else await writer.flush();
    const status = writer.status();
    if (status.writeFailures < 1) throw new Error('log_fault_not_observed');
    faults.push({ boundary: config.fault, observed: true, code: status.lastError ?? 'unknown' });
  } finally {
    await writer.close();
    rmSync(blocked, { recursive: true, force: true });
    if (existsSync(base)) rmSync(base);
  }
}

// Test-only trusted assembly. The production defaults and runtime routes are unchanged.
if (config.traceCollectorUrl && !/^http:\/\/127\.0\.0\.1:\d+\/v1\/traces$/.test(config.traceCollectorUrl)) throw Error('loopback_collector_required');
const telemetry = config.traceCollectorUrl ? createHostTelemetry({ enabled: true, collectorUrl: config.traceCollectorUrl,
  headers: { authorization: sentinels.credential }, sampleRatio: 1, maxQueueSize: 1024, maxExportBatchSize: 64,
  scheduledDelayMs: 100, exportTimeoutMs: 1000, shutdownTimeoutMs: 2000 }) : undefined;
if (telemetry && !telemetry.enabled) throw Error('trace_sdk_not_enabled');
host = await startHost({ ...(telemetry ? { runTraceSink: createRunTraceSink(telemetry.tracer) } : {}), dataRoot: config.dataRoot, env: process.env,
  capabilityCatalog: createStaticRuntimeCapabilityCatalog([{ runtimeId: 'fake', providers }]),
  workRecordingMode: 'required',
  ...(runScenario ? { executionReadiness: async ({ sourceRoot }) => {
    // A real missing local prerequisite rejects preview before any Run exists.
    return runScenario.id === 'preflight-rejected' && !existsSync(join(sourceRoot, 'required-ready.marker'))
      ? [{ stage: 'runtime', reason: 'runtime_prerequisite_missing' }] : [];
  } } : {}),
  ...(runScenario || resilience ? { notificationChannels: [{ channelId: 'local-results', async send(input) {
    if (input.signal.aborted) throw new Error('cancelled');
    const receipt = { deliveryId: input.deliveryId, attempt: input.attempt };
    deliveries.push(receipt);
    if (resilience) appendFileSync(join(config.dataRoot, 'resilience-deliveries.jsonl'), JSON.stringify(receipt) + '\n');
    return receipt;
  }, async cancel() { return true; } }] } : {}),
  workRuntimeFactory(context) {
    const makeFactory = (taskId?: string) => createFakeWorkRuntimeFactory({ providers, commandProcess: createCommandProcessAdapter(),
      toolCommands: { probe: { argv: [process.execPath, '-e', 'process.exitCode=0'], timeoutMs: 5000 } },
      script: { schemaVersion: 1, steps: [
        { op: 'read_input', purpose: 'requirements' },
        { op: 'write_file', path: 'result.txt', content: sentinels.code + '\n' },
        ...(runScenario && !runScenario.noChange && taskId || resilience && taskId
          ? [{ op: 'write_file', path: `${taskId}.txt`, content: sentinels.code + '\n' }] : []),
        { op: 'tool_command', name: 'probe' },
        { op: 'message', role: 'assistant', text: sentinels.output },
        { op: 'usage', inputTokens: 11, outputTokens: 3, costUsdMicros: null },
      ], result: { terminal: 'completed', reason: null, exitCode: 0, signal: null, durationMs: 1,
        usage: { inputTokens: 11, outputTokens: 3, costUsdMicros: null } } },
    })(context);
    const factory = makeFactory();
    return { ...factory, entries: factory.entries.map(entry => (rebindTestRuntimeEntry({ ...entry, adapter: {
      async start(request: import('../../../packages/core/src/ports/runtime-execution.ts').RuntimeExecutionRequest) {
        if (request.identity.purpose !== 'work') throw new Error('only_work_allowed');
        const scope: DebugScope = { projectId: request.projectId, featureId: request.featureId,
          runId: request.identity.runId, taskId: request.identity.taskId, attemptId: request.identity.attemptId,
          sessionId: request.sessionId };
        // Production metadata enrichment resolves the authorized Batch identity.
        starts.push(scope);
        if (resilience) appendFileSync(join(config.dataRoot, 'resilience-starts.jsonl'), JSON.stringify(scope) + '\n');
        const released = new Promise<void>(resolve => { runtimeGates.set(scope.attemptId!, resolve); });
        if (resilience?.boundary === 'independent-tasks') runtimeTrace.push({ phase: 'ready', scope });
        send({ kind: 'runtime_started', identity: scope });
        if (runScenario || resilience) send({ kind: `runtime_started-${scope.taskId}`, identity: scope });
        await released;
        if (resilience?.boundary === 'independent-tasks') runtimeTrace.push({ phase: 'released', scope });
        if (config.fault === 'write') {
          rejectWrite = true;
          host.core.logger.log('warn', 'fixture.write', scope);
        } else if (config.fault === 'serialization' || config.fault === 'redaction') {
          const fault = projectionFault(config.fault);
          host.core.logger.log('info', `fixture.${config.fault}`, fault.fields);
          if (!fault.observed()) throw new Error('projection_fault_not_observed');
          faults.push({ boundary: config.fault, observed: true, code: 'log_projection_failed' });
        }
        // Do not alter the business request; explicitly probe unknown sensitive fields.
        const otel = telemetry ? host.core.runTrace.context({ ...scope, sessionId: undefined }) : undefined;
        host.core.logger.log('info', 'fixture.safe', { ...scope, ...(otel ? { traceId: otel.traceId, otelSpanId: otel.spanId } : {}), facts: { prompt: sentinels.prompt,
          output: sentinels.output, code: sentinels.code, credential: sentinels.credential } });
        const adapter = runScenario || resilience ? makeFactory(request.identity.taskId).entries[0].adapter : entry.adapter;
        const handle = await adapter.start(request);
        void handle.stopped.then(stop => {
          let confirmed = false;
          try {
            const evidence = validateRuntimeStopEvidence(stop);
            confirmed = evidence.confirmed;
            stops.push({ scope, confirmed, checkedAtUtc: evidence.checkedAtUtc });
          } catch { stops.push({ scope, confirmed: false, checkedAtUtc: null }); }
          if (resilience?.boundary === 'independent-tasks') runtimeTrace.push({ phase: 'stopped', scope, confirmed });
        }, () => {
          stops.push({ scope, confirmed: false, checkedAtUtc: null });
          if (resilience?.boundary === 'independent-tasks') runtimeTrace.push({ phase: 'stopped', scope, confirmed: false });
        });
        if ((['new-attempt', 'late-result'].includes(resilience?.boundary ?? '') && starts.length === 1)
          || resilience?.boundary === 'feature-failure' && request.identity.taskId === 'feature-left') {
          return { ...handle, result: handle.result.then(result => ({ ...validateRuntimeExecutionResult(result), terminal: 'error' as const,
            reason: 'controlled_runtime_failure', exitCode: 7 })) };
        }
        return handle;
      },
    } }))) };
  },
});

// Recorder fault is injected into the actual publication port and only the first
// session event chunk. Other evidence/settlement files retain the real publisher.
if (config.fault === 'recorder-required') {
  const files = host.core.artifactFileStore;
  const publish = files.publishStaging.bind(files);
  let injected = false;
  files.publishStaging = async (staging, key, ...args) => {
    const validKey = key as { projectId: string; artifactId: string };
    const artifact = await host.core.artifactStore.getArtifact(validKey.projectId, validKey.artifactId);
    if (!injected && artifact.locator.includes('/event-log/')) {
      injected = true;
      faults.push({ boundary: 'recorder-required', observed: true, code: 'event_publish_failed' });
      throw new Error('controlled_recorder_publication_failure');
    }
    return publish(staging, key, ...args);
  };
}

if (resilience) {
  const acquire = host.core.gitPublicMetadataLock.acquire.bind(host.core.gitPublicMetadataLock);
  host.core.gitPublicMetadataLock.acquire = async input => {
    gitLocks.push({ operationId: input.operationId, phase: 'waiting' });
    const lease = await acquire(input);
    gitLocks.push({ operationId: input.operationId, phase: 'held' });
    if (holdGit) {
      holdGit = false; send({ kind: 'git_held', operationId: input.operationId });
      await new Promise<void>(resolve => { releaseGit = resolve; });
    }
    return { ...lease, async release() {
      await lease.release(); gitLocks.push({ operationId: input.operationId, phase: 'released' });
    } };
  };
  if (resilience.boundary === 'notification-missing') {
    const record = host.core.notificationDeliveryStore.recordDeliveryResult.bind(host.core.notificationDeliveryStore);
    let rejected = false;
    host.core.notificationDeliveryStore.recordDeliveryResult = input => {
      if (!rejected) { rejected = true; faults.push({ boundary: 'notification-missing', observed: true, code: 'receipt_write_failed' });
        throw Error('controlled_notification_result_missing'); }
      return record(input);
    };
  }
}

async function handle(message: Record<string, unknown>) {
  const id = message.id;
  if (message.kind === 'close') {
    if (closing) return;
    closing = true;
    for (const release of runtimeGates.values()) release(); runtimeGates.clear();
    releaseGit?.();
    try {
      const workClosed = await host.core.workExecution.close();
      if (!workClosed.closed) throw new Error('fixture_work_stop_unconfirmed');
      await host.close();
    } finally {
      await telemetry?.shutdown();
      if (telemetry) appendFileSync(join(operationalDir, 'telemetry.jsonl'), JSON.stringify({ event: 'fixture.telemetry.closed', commit: config.commit, platform: process.platform, node: process.version, enabled: telemetry.enabled, ...telemetry.status() }) + '\n');
      boundary?.restore();
    }
    send({ kind: 'closed', faults, starts, stops });
    clearTimeout(watchdog);
    process.disconnect?.();
    return;
  }
  if (message.kind !== 'control') return;
  let result: unknown;
  switch (message.operation) {
    case 'release-runtime': {
      const selected = message.attemptId as string | undefined;
      for (const [id, release] of runtimeGates) if (!selected || id === selected) { release(); runtimeGates.delete(id); }
      result = { released: true }; break;
    }
    case 'arm-boundary': boundary?.arm(); result = { armed: !!boundary }; break;
    case 'hold-git': holdGit = true; result = { armed: true }; break;
    case 'release-git': releaseGit?.(); releaseGit = undefined; result = { released: true }; break;
    case 'stale-result': {
      const session = openSqliteStorageSession({ path: host.core.pathService.databaseFilePath() });
      try {
        result = createSqliteAttemptLifecycleStore(session, { workspaceAuthority: host.core.workWorkspaceAuthority })
          .apply(message.notification);
      } finally { session.close(); }
      break;
    }
    case 'scan': result = await host.core.workExecution.scan(); break;
    case 'progress-flush': host.core.executionProgress.tick(); await host.core.executionDebug.flush(); result = host.core.executionProgress.diagnostics(); break;
    case 'quiesce': host.core.workExecution.enterQuiesce(); host.core.notificationRuntime.enterQuiesce(); result = { quiesced: true }; break;
    case 'inspect': result = { starts, stops, faults, deliveries, gitLocks, runtimeTrace, runtimeGates: [...runtimeGates.keys()], boundary: boundary?.inspect(), debug: host.core.executionDebug.status() }; break;
    case 'file-fault': {
      const scope = message.scope as DebugScope;
      await fileFault(scope, config.fault === 'rotation');
      result = { faults }; break;
    }
    case 'context': {
      const scopes = message.scopes as DebugScope[];
      if (scopes.length !== 2 || scopes.some(scope => !starts.some(start => start.runId === scope.runId && start.taskId === scope.taskId))) throw new Error('unknown_work_identity');
      const readContext = async (scope: DebugScope) => {
        const records = [];
        let after = 0;
        for (let page = 0; page < fixtureLimits.maxPages; page++) {
          const result = await host.core.executionDebug.read({ runId: scope.runId, taskId: scope.taskId, after, limit: 200 });
          records.push(...result.records.filter(row => row.event.startsWith('context.')));
          if (!result.truncated) return { ...result, records };
          if (result.cursor <= after) throw new Error('context_pagination_stalled');
          after = result.cursor;
        }
        throw new Error('context_pagination_exhausted');
      };
      const barrier = createOverlapBarrier(scopes.map(scope => scope.runId!), 5000);
      const tasks = scopes.map(scope => host.core.executionDebug.run(scope, async () => {
        debugEvent('context.ready');
        await barrier.arrive(scope.runId!);
        debugEvent('context.released');
      }));
      for (const task of tasks) void task.catch(() => {});
      try {
        await barrier.waitReady();
        await host.core.executionDebug.flush();
        const before = await Promise.all(scopes.map(readContext));
        barrier.release(); await Promise.all(tasks);
        result = { before, after: await Promise.all(scopes.map(readContext)) };
      } finally { barrier.dispose(); await Promise.allSettled(tasks); }
      break;
    }
    case 'persistence': {
      const scope = message.scope as DebugScope;
      await host.core.executionDebug.flush();
      const writer = createExecutionDebug({ dataRoot: config.dataRoot, maxFileBytes: fixtureLimits.rotationBytes, maxFiles: 3 });
      try {
        await writer.configure({ enabled: true });
        const path = join(config.dataRoot, 'logs', 'debug', `${scope.batchId}.jsonl`);
        mkdirSync(join(config.dataRoot, 'logs', 'debug'), { recursive: true });
        // A genuine old-schema compatible record followed by an incomplete tail.
        writeFileSync(path, JSON.stringify({ schemaVersion: 1, sequence: 1, time: '2026-01-01T00:00:00.000Z',
          event: 'legacy.record', phase: 'decision', hostInstanceId: 'old-host', sourceRevision: config.commit, ...scope }) + '\n{"partial":');
        writer.run(scope, () => debugEvent('persist.first', { count: 0 }));
        await writer.flush();
        const first = await writer.read({ batchId: scope.batchId });
        for (let count = 1; count <= 10; count++) {
          writer.run(scope, () => debugEvent('persist.record', { count })); await writer.flush();
        }
        const page = await writer.read({ batchId: scope.batchId });
        result = { first, page };
      } finally { await writer.close(); }
      break;
    }
    default: throw new Error('unknown_control');
  }
  send({ kind: `result-${id}`, result });
}

process.on('message', (message: Record<string, unknown>) => {
  rpc = rpc.then(() => handle(message)).catch(() => { send({ kind: `result-${message.id}`, error: 'fixture_control_failed' }); });
});
process.on('disconnect', () => { if (!closing) void host.close().finally(() => process.exit(1)); });
const watchdog = setTimeout(() => { void host.close().finally(() => process.exit(9)); }, 240_000);
send({ kind: 'ready', pid: process.pid, cwd: process.cwd(), home: homedir(), tmpdir: tmpdir() });
