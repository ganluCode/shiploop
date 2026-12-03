/** Fresh Git/SQLite/Host resources. All business writes use the real CLI. */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { fileURLToPath } from 'node:url';
import { createAcceptanceFixture } from '../p02-4/acceptance-fixture.ts';
import { OwnedProcessTree } from '../../../scripts/acceptance/owned-process-tree.ts';
import { createProcessSupervisor, type ManagedChild, type ProcessExitResult } from '../host/managed-child.ts';
import { startLoggingCli, type CliObservation } from './logging-cli.ts';
import { fixtureLimits, sentinels, validateFixtureConfig, type LoggingFault, type PhaseGroup } from './scenario-config.ts';
import { git } from '../git-repo.ts';
import type { DebugPage, DebugScope } from '../../../packages/core/src/ports/execution-debug.ts';
import { validateRunScenario, runScenarioTaskIds } from '../p09-2/run-scenario-config.ts';
import { validateResilienceScenario, type ResilienceId } from '../p09-2/resilience-plan.ts';
import type { RunScenarioId } from '../p09-2/scenario-evidence.ts';

const HOST = fileURLToPath(new URL('./logging-host-child.ts', import.meta.url));
const SOURCE = fileURLToPath(new URL('../../../', import.meta.url));
const sha = (body: string | Buffer) => createHash('sha256').update(body).digest('hex');
export interface BusinessSnapshot {
  tasks: Record<string, unknown>[]; runs: Record<string, unknown>[]; attempts: Record<string, unknown>[];
  sessions: Record<string, unknown>[]; leases: Record<string, unknown>[]; slots: Record<string, unknown>[];
  gitOperations: Record<string, unknown>[]; workspaces: Record<string, unknown>[];
  taskDependencies?: Record<string, unknown>[];
  remoteRefs?: { branch: string; commit: string | null }[];
  repositories: { path: string; head: string; tree: string; status: string; commits: number; resultDigest: string | null }[];
}

export async function openLoggingFixture(options: { group: PhaseGroup; fault: LoggingFault; evidenceDir: string; debug?: boolean; runScenario?: RunScenarioId; resilience?: ResilienceId; traceCollectorUrl?: string }) {
  const resilience = options.resilience ? validateResilienceScenario(options.resilience) : undefined;
  const runScenario = options.runScenario ? validateRunScenario(options.runScenario) : undefined;
  const resources = createAcceptanceFixture({ prefix: 'shiploop-p09-', dataRootName: 'p09', stepMs: fixtureLimits.stopMs });
  const supervisor = createProcessSupervisor({ evidence: resources.evidence, defaultStop: { stepMs: fixtureLimits.stopMs } });
  const root = resources.root, dataRoot = resources.dataRoot(), repo = resources.repos.withHead;
  const commit = git(['rev-parse', 'HEAD'], SOURCE).trim();
  const identity = { commit, node: process.version };
  validateFixtureConfig({ ...identity, group: options.group, fault: options.fault });
  mkdirSync(options.evidenceDir, { recursive: true });
  const initialHead = git(['rev-parse', 'HEAD'], repo).trim();
  const remote = join(root, 'run-remote.git');
  if (runScenario || resilience) {
    git(['init', '--bare', remote], root);
    git(['remote', 'add', 'origin', remote], repo);
    if (runScenario?.noChange) {
      writeFileSync(join(repo, 'result.txt'), sentinels.code + '\n');
      git(['add', 'result.txt'], repo);
      git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'initial result'], repo);
    }
  }
  const cliProcesses: ReturnType<typeof startLoggingCli>[] = [], cliRecords: CliObservation[] = [], exits: { label: string; exit: ProcessExitResult }[] = [];
  let host: ManagedChild, hostRunning = false, projectId = '', phaseId = '', currentFeature = '', currentRun = '', currentBatch = '';
  let sequence = 0, disposed = false;
  const snapshots: { label: string; value: BusinessSnapshot }[] = [];
  const logSnapshots: { label: string; files: { name: string; sha256: string; bytes: number; text: string }[] }[] = [];
  const controls: { operation: string; result: unknown }[] = [];
  const commandIds: string[] = [];
  const trees = new Set<OwnedProcessTree>();
  const processTrees: { label: string; snapshot: ReturnType<OwnedProcessTree['snapshot']>; stopped: boolean }[] = [];
  let hostTree: OwnedProcessTree;
  async function finishTree(label: string, tree: OwnedProcessTree) {
    const snapshot = tree.snapshot();
    const stopped = await tree.finish(true);
    trees.delete(tree); processTrees.push({ label, snapshot, stopped });
    if (!stopped || !snapshot.identities.some(item => item.pid === snapshot.rootPid)
      || snapshot.identities.some(item => item.alive)) throw new Error(`${label}_descendant_stop_unconfirmed`);
  }
  const save = (name: string, body: unknown) => {
    if (!/^[a-z0-9_-]+\.json$/.test(name)) throw new Error('invalid_evidence_filename');
    writeFileSync(join(options.evidenceDir, name), JSON.stringify({ schemaVersion: 1, identity,
      group: options.group, fault: options.fault, ...body as object }, null, 2) + '\n');
  };
  const inspectLogs = (label: string) => {
    const files: { name: string; sha256: string; bytes: number; text: string }[] = [];
    for (const category of ['debug', 'batches', 'operational']) {
      const dir = join(dataRoot, 'logs', category);
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir).sort()) {
        const path = join(dir, name), info = lstatSync(path);
        if (!info.isFile() || info.isSymbolicLink()) continue;
        if (info.size > fixtureLimits.maxFileBytes) throw new Error('fixture_log_size_exceeded');
        const bytes = readFileSync(path);
        const text = bytes.toString('utf8');
        for (const sentinel of Object.values(sentinels)) if (text.includes(sentinel)) throw new Error('sensitive_log_output');
        files.push({ name: `${category}/${name}`, sha256: sha(bytes), bytes: bytes.length, text });
      }
    }
    logSnapshots.push({ label, files });
    return files;
  };
  async function cli<T = Record<string, unknown>>(args: readonly string[]): Promise<T> {
    const child = startLoggingCli([...args, '--data-root', dataRoot, '--json'], root, resources.childEnv(), fixtureLimits.messageMs);
    cliProcesses.push(child);
    const tree = new OwnedProcessTree(child.pid); trees.add(tree);
    const observed = await child.exited;
    cliRecords.push(observed);
    await finishTree('cli', tree);
    if (!observed.exitObserved) throw new Error('cli_exit_unconfirmed');
    if (observed.timedOut) throw new Error('cli_timeout');
    if (observed.outputOverflow) throw new Error('cli_output_overflow');
    for (const sentinel of Object.values(sentinels)) if ((observed.stdout + observed.stderr).includes(sentinel)) throw new Error('sensitive_cli_output');
    if (observed.exit.code !== 0 || observed.exit.signal !== null) throw new Error(`cli_failed:${args.slice(0, 2).join('.')}:${observed.stderr}`);
    const envelope = JSON.parse(observed.stdout) as { ok: boolean; result: T };
    if (!envelope.ok) throw new Error(`cli_rejected:${args.slice(0, 2).join('.')}`);
    return envelope.result;
  }
  async function startHost(restarting = false) {
    host = supervisor.spawn({ scriptPath: HOST, cwd: root, env: resources.childEnv(), requireInside: root,
      config: { dataRoot, ...identity, ...(options.traceCollectorUrl ? { traceCollectorUrl: options.traceCollectorUrl } : {}), group: options.group, fault: restarting ? 'none' : options.fault,
        ...(runScenario ? { runScenario: runScenario.id } : {}), ...(resilience ? { resilience: resilience.id, restarting } : {}) }, label: 'p09-host' });
    hostTree = new OwnedProcessTree(host.pid); trees.add(hostTree);
    hostRunning = true;
    await host.waitReady(fixtureLimits.readyMs);
  }
  async function stopHost() {
    // verifyStopped observes the actual exit event, and escalates on failed close.
    const result = await host.verifyStopped({ stepMs: fixtureLimits.stopMs });
    exits.push({ label: 'host', exit: result });
    hostRunning = false;
    await finishTree('host', hostTree);
    if (result.code !== 0 || result.signal !== null) throw new Error('host_graceful_exit_failed');
    return result;
  }
  async function control<T = Record<string, unknown>>(operation: string, extra: object = {}): Promise<T> {
    const id = ++sequence;
    host.send({ kind: 'control', id, operation, ...extra });
    const message = await host.waitMessage(`result-${id}`, fixtureLimits.messageMs);
    if (message.error) throw new Error(String(message.error));
    controls.push({ operation, result: message.result });
    return message.result as T;
  }
  function input(name: string, value: unknown) {
    const path = join(root, `${name}.json`); writeFileSync(path, JSON.stringify(value)); return path;
  }
  function snapshot(label: string): BusinessSnapshot {
    const probe = resources.storageProbe();
    try {
      // Explicit columns: prompt, code, session bodies, config and credentials never enter evidence.
      const select = (sql: string) => probe.selectAll<Record<string, unknown>>(sql);
      const workspaces = select('SELECT feature_id, canonical_path, branch, base_commit FROM managed_workspaces ORDER BY feature_id');
      const paths = [...new Set([repo, ...workspaces.map(w => String(w.canonical_path))])].filter(existsSync);
      const result: BusinessSnapshot = {
        tasks: select('SELECT id, project_id, feature_id, status, revision, manual_block, execution_version FROM tasks ORDER BY id'),
        ...(resilience?.boundary === 'independent-tasks' ? { taskDependencies:
          select('SELECT project_id, feature_id, task_id, depends_on_id FROM task_dependencies ORDER BY task_id, depends_on_id') } : {}),
        runs: select('SELECT id, project_id, feature_id, batch_id, status, reason, revision, dispatch_ordinal, work_key FROM runs ORDER BY created_at, id'),
        attempts: select('SELECT id, project_id, feature_id, run_id, task_id, status, session_id, execution_version, owner_id, host_instance_id, error_kind, usage_summary FROM attempts ORDER BY created_at, id'),
        sessions: select('SELECT id, status, recording_watermark FROM sessions ORDER BY id'),
        leases: select('SELECT owner_id, state FROM workspace_leases ORDER BY owner_id'),
        slots: select('SELECT run_id, state FROM execution_slot_claims ORDER BY run_id'),
        gitOperations: select('SELECT id, run_id, attempt_id, operation_type, status, expected_head, actual_commit FROM git_operations ORDER BY id'),
        workspaces,
        ...(resilience ? { remoteRefs: [...new Set(workspaces.map(w => String(w.branch)))].sort().map(branch => ({ branch,
          commit: git(['ls-remote', '--heads', remote, `refs/heads/${branch}`], repo).trim().split(/\s/)[0] || null })) } : {}),
        repositories: paths.map(path => ({ path: path === repo ? 'source' : String(workspaces.find(w => w.canonical_path === path)?.feature_id),
          head: git(['rev-parse', 'HEAD'], path).trim(), tree: git(['rev-parse', 'HEAD^{tree}'], path).trim(),
          status: git(['status', '--porcelain'], path), commits: Number(git(['rev-list', '--count', `${initialHead}..HEAD`], path).trim()),
          resultDigest: existsSync(join(path, 'result.txt')) ? sha(readFileSync(join(path, 'result.txt'))) : null })),
      };
      snapshots.push({ label, value: result }); return result;
    } finally { probe.close(); }
  }
  async function authorize(taskId: string, prepareOnly = false) {
    const taskIds = resilience?.boundary === 'independent-tasks' ? [taskId, `${taskId}-independent`, `${taskId}-dependent`]
      : runScenario ? runScenarioTaskIds : [taskId];
    const imported = await cli<{ result: { feature: { id: string; planDigest: string } } }>(['feature', 'import', '--project', projectId,
      '--phase', phaseId, '--revision', '1', '--input', input(`plan-${taskId}`, { schemaVersion: 1,
        feature: { title: `Logging ${taskId}`, description: 'Controlled logging integration', sourceRefs: [], labels: [] },
        tasks: taskIds.map((id, index) => ({ id, title: 'Write deterministic result', complexity: 'low',
          ...(resilience?.boundary === 'independent-tasks'
            ? { dependsOn: index === 2 ? taskIds.slice(0, 2) : [] }
            : index > 0 ? { dependsOn: [taskIds[index - 1]] } : {}),
          requirementsRefs: [{ artifactId: requirementArtifact }], acceptance: { criteria: ['Real verification and controlled commit'] } })) })]);
    currentFeature = imported.result.feature.id;
    await cli(['feature', 'approve', currentFeature, '--project', projectId, '--digest', imported.result.feature.planDigest, '--revision', '1']);
    for (const id of taskIds) {
      const prepared = await cli<{ bindable: boolean }>(['task', 'prepare', id, '--project', projectId, '--feature', currentFeature,
        '--input', input(`inputs-${id}`, { items: [{ purpose: 'requirements', source: { kind: 'artifact', artifactId: requirementArtifact } }] })]);
      if (!prepared.bindable) throw new Error('required_input_not_bindable');
    }
    if (prepareOnly) return { scope: { projectId, featureId: currentFeature } as DebugScope,
      startArgs: [] as string[], commandId: '', preview: { status: 'prepared', previewDigest: '' } };
    const attemptLimit = resilience ? resilience.group === 'recovery' ? 4 : taskIds.length
      : runScenario && !runScenario.failCheck ? 2 : 1;
    const budget = input(`budget-${taskId}`, { batch: { maxRuns: resilience?.group === 'recovery' ? 4 : 1, maxTotalAttempts: attemptLimit, maxRuntimeStarts: attemptLimit,
      maxNoProgressRuns: resilience?.group === 'recovery' ? 4 : 1, deadlineUtcMs: Date.now() + fixtureLimits.workMs },
      run: { maxAttemptsPerRun: attemptLimit, runTimeLimitMs: fixtureLimits.workMs } });
    const preview = await cli<{ status: string; previewDigest: string; blocked?: unknown }>(['execution', 'preview', currentFeature, '--project', projectId, '--input', budget]);
    if (runScenario?.id === 'preflight-rejected') {
      if (preview.status === 'ready') throw new Error('expected_preflight_rejection');
      return { scope: { projectId, featureId: currentFeature } as DebugScope, startArgs: [] as string[], commandId: '', preview };
    }
    if (preview.status !== 'ready') throw new Error('preview_not_ready');
    const commandId = randomUUID(); commandIds.push(commandId);
    const startArgs = ['execution', 'start', currentFeature, '--project', projectId, '--input', budget,
      '--preview-digest', preview.previewDigest, '--confirm', '--command-id', commandId];
    const accepted = await cli<{ status: string; runId: string; batchId: string }>(startArgs);
    if (accepted.status !== 'accepted') throw new Error('execution_not_accepted');
    currentRun = accepted.runId; currentBatch = accepted.batchId;
    const started = await host.waitMessage('runtime_started', fixtureLimits.messageMs);
    const scope = { ...started.identity as DebugScope, batchId: currentBatch };
    if (scope.runId !== currentRun || scope.taskId !== taskId) throw new Error('runtime_identity_mismatch');
    if (resilience) await host.waitMessage(`runtime_started-${taskId}`, fixtureLimits.messageMs);
    return { scope, startArgs, commandId, preview };
  }
  async function blockCurrentTask(taskId: string) {
    const probe = resources.storageProbe();
    let revision: number, digest: string;
    try {
      revision = probe.selectAll<{ revision: number }>('SELECT revision FROM tasks WHERE id = ?', [taskId])[0].revision;
      digest = probe.selectAll<{ plan_digest: string }>('SELECT plan_digest FROM features WHERE id = ?', [currentFeature])[0].plan_digest;
    } finally { probe.close(); }
    return cli(['task', 'block', taskId, '--project', projectId, '--digest', digest, '--revision', String(revision),
      '--description', 'Controlled Phase manual gate']);
  }
  function runFacts() {
    const probe = resources.storageProbe();
    try {
      const q = (sql: string) => probe.selectAll<Record<string, unknown>>(sql);
      return {
        verification: q('SELECT id,project_id,feature_id,run_id,task_id,attempt_id,operation,status,started_at,ended_at FROM verification_batches ORDER BY id'),
        budgets: q('SELECT id,status,attempts_created,runtime_starts,no_progress_runs,revision FROM execution_batches ORDER BY id'),
        notifications: q('SELECT id,project_id,event_id,channel_id,event_type,status,attempt_count,last_receipt FROM notification_deliveries ORDER BY id'),
        results: q('SELECT id,delivery_id,attempt,outcome,receipt FROM notification_delivery_results ORDER BY id'),
        events: q('SELECT id,sequence,event_type,aggregate_id,run_id,attempt_id FROM state_events ORDER BY sequence'),
        closeouts: q('SELECT run_id,feature_id,status,revision FROM feature_closeouts ORDER BY run_id'),
        pushes: q('SELECT operation_id,run_id,branch,commit_sha,status FROM git_pushes ORDER BY operation_id'),
        sessions: q('SELECT id,attempt_id,status,recording_watermark FROM sessions ORDER BY id'),
      };
    } finally { probe.close(); }
  }
  async function waitSettled() {
    const deadline = Date.now() + fixtureLimits.workMs;
    // Poll actual SQLite state under a bounded deadline. No sleep is used as evidence of overlap.
    while (Date.now() < deadline) {
      const probe = resources.storageProbe();
      try {
        const runs = probe.selectAll<{ status: string }>('SELECT status FROM runs WHERE id = ?', [currentRun]);
        const tasks = probe.selectAll<{ status: string }>('SELECT status FROM tasks WHERE feature_id = ?', [currentFeature]);
        if (runs.length === 1 && ['succeeded', 'failed', 'paused', 'cancelled'].includes(runs[0].status)
          && !tasks.some(task => task.status === 'running')) {
          const stopped = probe.selectAll<{ n: number }>('SELECT COUNT(*) AS n FROM workspace_leases')[0].n === 0
            && probe.selectAll<{ n: number }>("SELECT COUNT(*) AS n FROM execution_slot_claims WHERE state IN ('held','quarantined')")[0].n === 0;
          if (stopped) return;
        }
      } finally { probe.close(); }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('work_timeout');
  }
  let requirementArtifact = '';
  const fixture = { root, dataRoot, repo, identity, snapshots, logSnapshots, controls, exits, cliRecords,
    cli, control, snapshot, inspectLogs, authorize, waitSettled, stopHost, startHost, blockCurrentTask, runFacts,
    async crashHost() {
      if (!hostRunning) throw Error('host_not_running');
      host.kill('SIGKILL');
      const exit = await host.verifyStopped({ ipcClose: false, stepMs: fixtureLimits.stopMs });
      exits.push({ label: 'host-crash', exit }); hostRunning = false;
      await finishTree('host-crash', hostTree);
      if (exit.signal !== 'SIGKILL') throw Error('host_crash_exit_unconfirmed');
      return exit;
    },
    async waitBoundary() {
      const path = join(dataRoot, 'resilience-boundary.json'), end = Date.now() + fixtureLimits.messageMs;
      while (Date.now() < end) {
        if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8')) as { boundary: string; eventId?: string; sequence?: number };
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw Error('resilience_boundary_timeout');
    },
    ledger(name: 'starts' | 'deliveries') {
      const path = join(dataRoot, `resilience-${name}.jsonl`);
      return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
    },
    async runControl(operation: 'pause' | 'resume', runId = currentRun) {
      const row = snapshot('control-revision').runs.find(row => row.id === runId);
      if (!row) throw Error('run_missing');
      return cli(['execution', operation, '--project', projectId, '--run', runId, '--revision', String(row.revision)]);
    },
    async retryRun() {
      const result = await cli<{ runId: string }>(['execution', 'start', currentFeature, '--project', projectId, '--retry-batch', currentBatch, '--confirm']);
      currentRun = result.runId;
      return host.waitMessage('runtime_started', fixtureLimits.messageMs);
    },
    async authorizeMany(taskIds: readonly [string, string]) {
      const features = [];
      for (const id of taskIds) features.push((await authorize(id, true)).scope.featureId!);
      const budget = input('parallel-budget', { batch: { maxRuns: 2, maxTotalAttempts: 2, maxRuntimeStarts: 2,
        maxNoProgressRuns: 2, deadlineUtcMs: Date.now() + fixtureLimits.workMs },
        run: { maxAttemptsPerRun: 1, runTimeLimitMs: fixtureLimits.workMs } });
      const select = ['--project', projectId, ...features.flatMap(id => ['--feature', id]), '--input', budget];
      const preview = await cli<{ status: string; previewDigest: string }>(['execution', 'preview', ...select]);
      if (preview.status !== 'authorization_ready') throw Error('parallel_preview_not_authorized');
      const accepted = await cli<{ status: string; batchId: string }>(['execution', 'start', ...select,
        '--preview-digest', preview.previewDigest, '--confirm']);
      if (accepted.status !== 'accepted') throw Error('parallel_start_rejected');
      currentBatch = accepted.batchId;
      const ready = [];
      for (const taskId of taskIds) ready.push(await host.waitMessage(`runtime_started-${taskId}`, fixtureLimits.messageMs));
      return ready;
    },
    async waitMessage(kind: string) { return host.waitMessage(kind, fixtureLimits.messageMs); },
    injectGitReceiptFailure(enabled: boolean) {
      const probe = resources.storageProbe(); const databasePath = probe.path; probe.close();
      const db = new Database(databasePath, { fileMustExist: true });
      try {
        if (enabled) db.exec(`CREATE TRIGGER resilience_git_receipt BEFORE UPDATE OF status ON git_operations
          WHEN NEW.status='succeeded' BEGIN SELECT RAISE(ABORT, 'controlled_git_receipt_missing'); END`);
        else db.exec('DROP TRIGGER IF EXISTS resilience_git_receipt');
      } finally { db.close(); }
    },
    failFinalizationCheck(enabled: boolean) {
      const path = join(root, 'fail-finalization.marker');
      if (enabled) writeFileSync(path, 'fail'); else if (existsSync(path)) unlinkSync(path);
    },
    async nextRuntime(taskId: string) { return host.waitMessage(`runtime_started-${taskId}`, fixtureLimits.messageMs); },
    remoteRef(branch: string) { return git(['ls-remote', '--heads', remote, `refs/heads/${branch}`], repo).trim().split(/\s/)[0] || null; },
    ids: () => ({ projectId, phaseId, featureId: currentFeature, runId: currentRun, batchId: currentBatch }),
    async pages(query: { runId?: string; taskId?: string }) {
      const records: DebugPage['records'][number][] = [];
      let after = 0;
      for (let page = 0; page < fixtureLimits.maxPages; page++) {
        const args = ['debug', 'logs', '--limit', String(fixtureLimits.pageLimit), '--after', String(after),
          ...(query.runId ? ['--run', query.runId] : []), ...(query.taskId ? ['--task', query.taskId] : [])];
        const result = await cli<DebugPage>(args);
        if (result.records.some(record => record.sequence <= after)) throw new Error('pagination_not_progressing');
        records.push(...result.records);
        if (!result.truncated) return records;
        if (result.cursor <= after) throw new Error('pagination_stalled');
        after = result.cursor;
      }
      throw new Error('pagination_budget_exhausted');
    },
    async dispose(outcome: string) {
      if (disposed) return;
      const failures: string[] = [];
      try { inspectLogs('finally'); } catch { failures.push('log_capture_failed'); }
      try { snapshot('finally'); } catch { failures.push('snapshot_capture_failed'); }
      for (const child of cliProcesses) {
        try {
          const observed = await child.stop(); exits.push({ label: 'cli', exit: observed.exit });
          if (!observed.exitObserved) failures.push('cli_exit_unconfirmed');
        }
        catch { failures.push('cli_stop_failed'); }
      }
      try { if (hostRunning) await stopHost(); } catch { failures.push('host_close_failed'); }
      try { await supervisor.dispose(); } catch { failures.push('host_stop_unconfirmed'); }
      for (const tree of trees) {
        try { await finishTree('cleanup', tree); } catch { failures.push('descendant_stop_unconfirmed'); }
      }
      // supervisor exit events remain independent from log messages.
      const processEvidence = resources.evidence.events();
      const allExited = failures.length === 0;
      save('evidence.json', { outcome, snapshots, logSnapshots, controls, cli: cliRecords, processes: processEvidence, processTrees, exits,
        cleanup: { processesStopped: allExited, resourcesRemoved: false, failures } });
      if (allExited) {
        try { await resources.dispose(); disposed = !existsSync(root); } catch { failures.push('resource_cleanup_failed'); }
      }
      save('cleanup.json', { outcome: failures.length ? 'inconclusive' : outcome, exits,
        cleanup: { processesStopped: allExited, exitObserved: exits.length > 0, resourcesRemoved: disposed, failures } });
      if (failures.length || !disposed) throw new Error(`logging_fixture_cleanup_failed:${failures.join(',')}`);
    },
  };
  try {
    await startHost();
    const project = await cli<{ result: { project: { id: string } } }>(['project', 'register', repo, '--name', 'P09 logging fixture']);
    projectId = project.result.project.id;
    const detected = await cli<{ result: { profile: { version: number } } }>(['project', 'profile', 'detect', projectId, '--confirm']);
    await cli(['project', 'profile', 'confirm', projectId, '--revision', String(detected.result.profile.version), '--input', input('profile', detected.result.profile), '--confirm']);
    const strategy = { runtime: 'fake', provider: 'p09-provider', model: 'p09-script' };
    const check = { checkKey: 'result', scope: 'task', kind: 'command', required: true,
      argv: [process.execPath, '-e', `const fs=require('node:fs'),crypto=require('node:crypto');if(${runScenario?.failCheck === true ? 'true' : 'false'}||crypto.createHash('sha256').update(fs.readFileSync('result.txt')).digest('hex')!=='${sha(sentinels.code + '\n')}')process.exitCode=1;console.log('SHIPLOOP_NODE_CHECK_RESULT='+JSON.stringify({schemaVersion:1,protocol:'shiploop.node-check',collected:true,testCount:1,targets:['result']}));`],
      cwdRef: null, environmentRef: null, timeout: 5000, requirementRefs: ['F-007'] };
    await cli(['config', 'create', '--scope', 'project', '--project', projectId, '--input', input('config', { schemaVersion: 2,
      strategies: { defaultStrategy: strategy, modelMap: { low: strategy } }, policies: {
        workspaceCleanup: { enabled: false },
        executionLimits: { maxConcurrentWorks: resilience?.group === 'concurrency' && resilience.boundary !== 'independent-tasks' ? 2 : 1, workTimeoutMs: fixtureLimits.workMs },
        deliveryPolicy: { commitMode: 'task_and_feature', gitIdentity: { name: 'Confirmed Test', email: 'test@example.invalid', confirmed: true }, deliveryActions: ['commit'],
          ...(runScenario || resilience ? { auto_push: runScenario?.push ?? true, push_remote: 'origin' } : {}) },
        verification: { requireChecksBeforeDone: true, checkDefinitions: [check], fullFallback: { checkRefs: ['result'] },
          ...(resilience?.boundary === 'finalization-only' ? { checkDefinitions: [check, { ...check, checkKey: 'finalization', scope: 'feature',
            argv: [process.execPath, '-e', `if(require('node:fs').existsSync(${JSON.stringify(join(root, 'fail-finalization.marker'))}))process.exitCode=7;console.log('SHIPLOOP_NODE_CHECK_RESULT='+JSON.stringify({schemaVersion:1,protocol:'shiploop.node-check',collected:true,testCount:1,targets:['finalization']}));`] }], featureChecks: ['finalization'] } : {}) },
      } })]);
    const baseline = await cli<{ state: string; checks: { output: { artifactId: string } }[] }>(['baseline', 'run', '--project', projectId, '--input', input('baseline', {
      checks: [{ checkKey: 'requirements', kind: 'command', argv: [process.execPath, '-e', `process.stdout.write(Buffer.from('${Buffer.from(sentinels.prompt).toString('hex')}','hex'))`], timeoutMs: 5000, required: true }],
    }), '--confirm', '--wait']);
    if (baseline.state !== 'passed') throw new Error('baseline_failed');
    requirementArtifact = baseline.checks[0].output.artifactId;
    const phase = await cli<{ result: { phase: { id: string } } }>(['phase', 'create', '--project', projectId, '--title', 'P09 logging']);
    phaseId = phase.result.phase.id;
    await cli(['debug', options.debug === false ? 'off' : 'on']);
    snapshot('before'); return fixture;
  } catch (error) {
    try { await fixture.dispose('fail'); } catch (cleanup) { throw new AggregateError([error, cleanup], 'logging_fixture_setup_failed'); }
    throw error;
  }
}
export type LoggingFixture = Awaited<ReturnType<typeof openLoggingFixture>>;
