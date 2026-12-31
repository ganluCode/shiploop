import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { deriveDefaultDataRoot } from 'shiploop-core';
import { homedir } from 'node:os';
import { computeDataRootIdentity } from '../contract/index.js';
import { acquirePrivateFileLock, acquireWriterLock, type WriterLock } from '../locking/index.js';
import {
  bindings,
  controlDir,
  ensureControlDir,
  readControl,
  resolveMigratedRoot,
  writeControl,
} from '../storage/migration-root.js';
import { archive, copyTree, preflight, scan, verifyArchive } from '../storage/migration-files.js';
import {
  inspectCompatibility,
  prepareReplica,
  verifyReplica,
  verifyLiveReplica,
} from '../storage/migration-compat.js';
import {
  activeRuns,
  assertQuiet,
  pauseRuns,
  resumeRuns,
  reconcilePause,
  type PauseIntent,
} from './migration-runs.js';
import { inspectWorktrees, repairWorktrees, type WorktreeLocation } from '../storage/migration-git.js';

type Stage =
  | 'starting'
  | 'quiescing'
  | 'backing_up'
  | 'copying'
  | 'verifying'
  | 'switching'
  | 'starting_host'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'rollback_required';
interface State {
  id: string;
  original: string;
  source: string;
  sourceIno: string;
  target: string;
  parentIno: string;
  backupIno?: string;
  stage: Stage;
  bytes: number;
  copiedBytes: number;
  pendingRuns: string[];
  pauseIntent?: PauseIntent;
  worktrees: WorktreeLocation[];
  backupPath?: string;
  archiveHash?: string;
  digest?: string;
  wasRunning: boolean;
  error?: string;
  canCleanup?: boolean;
  pid?: number;
  cleaned?: boolean;
  stageIno?: string;
  rebuilding?: boolean;
  switchingGit?: boolean;
}
export interface MigrationInput {
  action: string;
  source?: string;
  to?: string;
  backupDir?: string;
  previewDigest?: string;
  id?: string;
  cli: string;
}
const save = (s: State) => writeControl('state.json', s);
const current = () => readControl<State>('state.json');
const staging = (s: State) => join(dirname(s.target), '.shiploop-stage-' + s.id);
const backupDir = (s: State) => (s.backupPath ? dirname(s.backupPath) : undefined);
const committed = (s: State) => bindings().some((b) => b.marker === s.id && b.target === s.target);
const gate = (...roots: string[]) => writeControl('gate.json', { roots });
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function inode(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory()) throw Error('not_directory');
  return String(stat.ino);
}
function safeError(error: unknown) {
  const reason = error instanceof Error && /^(migration_[a-z_]+): /.exec(error.message);
  if (reason) return reason[1]!;
  return error instanceof Error && /^[a-zA-Z0-9_.:-]{1,128}$/.test(error.message)
    ? error.message
    : ((error as NodeJS.ErrnoException)?.code ?? 'migration_failed');
}
function cancelled(s: State) {
  return readControl<string>('cancel.json') === s.id;
}
function checkCancel(s: State) {
  if (cancelled(s)) throw Error('migration_cancelled');
}
function activate(s: State) {
  const records = bindings();
  const previous = records.find((r) => r.target === s.source);
  const aliases = [...new Set([...(previous?.aliases ?? []), s.original, s.source])];
  writeControl('roots.json', [
    ...records.filter((r) => r !== previous),
    { aliases, target: s.target, marker: s.id },
  ]);
}

function rootFor(input: MigrationInput) {
  const path = input.source ?? deriveDefaultDataRoot(homedir());
  if (!isAbsolute(path)) throw Error('absolute_path_required');
  return resolveMigratedRoot(path);
}

function resolvePlan(input: MigrationInput) {
  const original = resolve(input.source ?? deriveDefaultDataRoot(homedir()));
  const source = realpathSync(rootFor(input));
  if (!input.to || !isAbsolute(input.to) || (input.backupDir !== undefined && !isAbsolute(input.backupDir)))
    throw Error('absolute_path_required');
  const target = join(realpathSync(dirname(input.to)), basename(input.to));
  const backup = input.backupDir ? realpathSync(input.backupDir) : undefined;
  if (
    source === '/' ||
    !lstatSync(join(source, 'core.sqlite')).isFile() ||
    !lstatSync(join(source, 'host')).isDirectory() ||
    existsSync(join(source, '.git'))
  )
    throw Error('invalid_shiploop_root');
  for (const path of [source, target, backup].filter((p): p is string => !!p)) {
    if ((controlDir() + sep).startsWith(path + sep) || (path + sep).startsWith(controlDir() + sep))
      throw Error('control_path_overlap');
  }
  if (resolveMigratedRoot(target) !== target || existsSync(target)) throw Error('target_exists');
  const plan = {
    original,
    source,
    target,
    backup,
    sourceIno: inode(source),
    parentIno: inode(dirname(target)),
    backupIno: backup && inode(backup),
    worktrees: inspectWorktrees(source),
  };
  // The approval binds the directories. The data snapshot is frozen only after Host releases the writer lock.
  return { ...plan, previewDigest: digest(plan) };
}

async function preview(input: MigrationInput) {
  const plan = resolvePlan(input);
  const { source, target, backup } = plan;
  await inspectCompatibility(source);
  const { bytes, files } = await preflight(source, target, backup);
  return {
    source,
    target,
    previewDigest: plan.previewDigest,
    bytes,
    files,
    activeRuns: activeRuns(source).length,
    worktreeCount: plan.worktrees.length,
  };
}

async function host(cli: string, action: 'start' | 'stop' | 'status', root: string) {
  try {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [cli, 'host', action, '--data-root', root, '--json'],
      { timeout: 180000 },
    );
    const { ok, result } = JSON.parse(stdout);
    if (
      ok &&
      (action === 'stop'
        ? result.status === 'stopped'
        : result.lifecycleState === 'ready' && result.dataRootIdentity === computeDataRootIdentity(root))
    )
      return;
  } catch {
    /* expose a stable code, never subprocess output */
  }
  throw Error('host_' + action + '_failed');
}

function assertPaths(s: State) {
  const backup = backupDir(s);
  if (backup && (realpathSync(backup) !== backup || inode(backup) !== s.backupIno))
    throw Error('backup_directory_changed');
  if (
    realpathSync(s.source) !== s.source ||
    inode(s.source) !== s.sourceIno ||
    realpathSync(dirname(s.target)) !== dirname(s.target) ||
    inode(dirname(s.target)) !== s.parentIno
  )
    throw Error('directory_changed');
}
function ownedTarget(s: State) {
  return (
    s.stageIno &&
    lstatSync(s.target, { throwIfNoEntry: false })?.isDirectory() &&
    inode(s.target) === s.stageIno &&
    readFileSync(join(s.target, 'host', 'migration.id'), 'utf8') === s.id
  );
}

function discardStaging(s: State) {
  const tmp = staging(s);
  if (!existsSync(tmp) || !s.stageIno) return;
  if (realpathSync(tmp) !== tmp || inode(tmp) !== s.stageIno) throw Error('staging_changed');
  rmSync(tmp, { recursive: true });
  delete s.stageIno;
}
async function finalize(s: State, cli: string) {
  if (!committed(s)) {
    if (!existsSync(join(s.target, 'host/discovery.json'))) await verifyReplica(s.source, s.target);
    s.switchingGit = true;
    save(s);
    repairWorktrees(s.worktrees, s.source, s.target);
  }
  await host(cli, 'start', s.target);
  await host(cli, 'status', s.target);
  await verifyLiveReplica(s.source, s.target);
  await host(cli, 'status', s.target);
  if (!committed(s)) activate(s);
  s.switchingGit = false;
  gate();
  s.stage = 'completed';
  s.canCleanup = Boolean(s.archiveHash && !s.cleaned);
  save(s);
  await resumeRuns(s.target, s.pendingRuns, () => save(s));
}

async function work(s: State, cli: string) {
  let lock: WriterLock | undefined;
  const step = (stage: Stage) => {
    s.stage = stage;
    save(s);
    checkCancel(s);
  };
  try {
    assertPaths(s);
    reconcilePause(s.source, s.pendingRuns, s.pauseIntent);
    delete s.pauseIntent;
    if (committed(s)) {
      await finalize(s, cli);
      return;
    }
    if (s.switchingGit && !ownedTarget(s)) throw Error('published_target_unavailable');
    if (ownedTarget(s)) {
      // Recover an interrupted cutover. A changed source must never be replaced by a stale copy.
      lock = await acquireWriterLock({ canonicalRoot: s.source, timeoutMs: 0 });
      if ((await scan(s.source)).digest !== s.digest) throw Error('source_changed');
      gate(s.source, s.target);
      await finalize(s, cli);
      return;
    }
    s.bytes = (await preflight(s.source, s.target, backupDir(s))).bytes;
    await inspectCompatibility(s.source);
    step('quiescing');
    gate(s.source, s.target);
    if (existsSync(join(s.source, 'host/discovery.json'))) {
      s.wasRunning = true;
      save(s);
      await pauseRuns(s.source, s.pendingRuns, (intent) => {
        s.pauseIntent = intent;
        save(s);
        checkCancel(s);
      });
      await host(cli, 'stop', s.source);
    }
    lock = await acquireWriterLock({ canonicalRoot: s.source, timeoutMs: 0 });
    assertQuiet(s.source);
    await inspectCompatibility(s.source);
    if (digest(s.worktrees) !== digest(inspectWorktrees(s.source))) throw Error('worktree_set_changed');
    const snapshot = await scan(s.source);
    s.bytes = snapshot.bytes;
    if (s.rebuilding || s.digest !== snapshot.digest) {
      discardStaging(s);
      if (s.backupPath && s.digest !== snapshot.digest && existsSync(s.backupPath)) {
        s.backupPath = join(dirname(s.backupPath), 'shiploop-' + randomUUID() + '.tar.gz');
        delete s.archiveHash;
      }
      s.rebuilding = false;
    }
    s.digest = snapshot.digest;
    save(s);
    if (s.backupPath) {
      step('backing_up');
      // A crash can leave a published archive without its verification receipt.
      if (!s.archiveHash && existsSync(s.backupPath)) {
        s.backupPath = join(dirname(s.backupPath), 'shiploop-' + randomUUID() + '.tar.gz');
        save(s);
      }
      if (s.archiveHash) await verifyArchive(s.backupPath, s.archiveHash);
      else s.archiveHash = await archive(s.source, s.backupPath);
      save(s);
    }
    step('copying');
    const tmp = staging(s);
    if (!existsSync(tmp)) {
      mkdirSync(tmp, { mode: 0o700 });
      s.stageIno = inode(tmp);
      save(s);
    }
    if (inode(tmp) !== s.stageIno || realpathSync(tmp) !== tmp) throw Error('unsafe_staging');
    let last = 0;
    await copyTree(s.source, tmp, (bytes) => {
      s.copiedBytes = bytes;
      if (Date.now() - last > 250) {
        last = Date.now();
        save(s);
        checkCancel(s);
      }
    });
    step('verifying');
    if ((await scan(tmp)).digest !== snapshot.digest) throw Error('copy_digest_mismatch');
    s.rebuilding = true;
    save(s);
    await prepareReplica(s.source, tmp, s.target);
    mkdirSync(join(tmp, 'host'), { recursive: true, mode: 0o700 });
    writeFileSync(join(tmp, 'host/migration.id'), s.id, { mode: 0o600, flush: true });
    assertPaths(s);
    if ((await scan(s.source)).digest !== snapshot.digest) throw Error('source_changed');
    step('switching');
    if (lstatSync(s.target, { throwIfNoEntry: false })) throw Error('target_exists');
    renameSync(tmp, s.target);
    step('starting_host');
    await finalize(s, cli);
  } catch (e) {
    s.error = safeError(e);
    if (committed(s)) {
      s.stage = 'completed';
      gate();
    } else {
      try {
        if (s.switchingGit && !ownedTarget(s)) throw Error('published_target_unavailable');
        if (ownedTarget(s)) {
          if (existsSync(join(s.target, 'host/discovery.json'))) await host(cli, 'stop', s.target);
          const targetLock = await acquireWriterLock({ canonicalRoot: s.target, timeoutMs: 0 });
          try {
            repairWorktrees(s.worktrees, s.target, s.source);
            s.switchingGit = false;
            save(s);
            renameSync(s.target, staging(s));
          } finally {
            targetLock.releaseAfterWritesClosed();
          }
        }
        lock?.releaseAfterWritesClosed();
        gate();
        if (s.wasRunning) {
          if (inode(s.source) !== s.sourceIno || !lstatSync(join(s.source, 'core.sqlite')).isFile())
            throw Error('source_unavailable');
          await host(cli, 'start', s.source);
          reconcilePause(s.source, s.pendingRuns, s.pauseIntent);
          delete s.pauseIntent;
          await resumeRuns(s.source, s.pendingRuns, () => save(s));
        }
        s.stage = cancelled(s) ? 'cancelled' : 'failed';
        if (s.stage === 'cancelled') discardStaging(s);
      } catch (rollbackError) {
        s.error += ':' + safeError(rollbackError);
        s.stage = 'rollback_required';
      }
    }
  } finally {
    lock?.releaseAfterWritesClosed();
    delete s.pid;
    save(s);
  }
}

async function cleanup(s: State, cli: string) {
  if (s.cleaned) return s;
  if (
    s.stage !== 'completed' ||
    !committed(s) ||
    !s.archiveHash ||
    !s.backupPath ||
    !s.canCleanup ||
    s.pendingRuns.length ||
    resolveMigratedRoot(s.source) !== s.target
  )
    throw Error('cleanup_blocked');
  assertPaths(s);
  await verifyArchive(s.backupPath, s.archiveHash);
  await host(cli, 'status', s.target);
  const lock = await acquireWriterLock({ canonicalRoot: s.source, timeoutMs: 0 });
  try {
    assertQuiet(s.target);
    await verifyLiveReplica(s.source, s.target);
    if ((await scan(s.source)).digest !== s.digest) throw Error('source_changed');
    assertPaths(s);
    if (!ownedTarget(s) || !committed(s)) throw Error('target_changed');
    await host(cli, 'status', s.target);
    assertQuiet(s.target);
    inspectWorktrees(s.target);
    const retired = join(dirname(s.source), '.shiploop-retired-' + s.id);
    if (existsSync(retired)) throw Error('cleanup_path_occupied');
    renameSync(s.source, retired);
    if (inode(retired) !== s.sourceIno) throw Error('source_changed');
    rmSync(retired, { recursive: true });
    s.cleaned = true;
    s.canCleanup = false;
    save(s);
    return s;
  } finally {
    lock.releaseAfterWritesClosed();
  }
}

function live(s: State) {
  if (!s.pid) return false;
  try {
    process.kill(s.pid, 0);
    return true;
  } catch {
    return false;
  }
}
function status(s?: State) {
  if (!s) return { stage: 'idle' };
  if (!live(s) && !['completed', 'failed', 'cancelled', 'rollback_required'].includes(s.stage)) {
    return { ...s, stage: 'failed', error: 'worker_interrupted' };
  }
  return s;
}

async function launch(s: State, cli: string) {
  s.stage = 'starting';
  delete s.error;
  writeControl('cancel.json', '');
  const child = spawn(process.execPath, [cli, 'data', '_worker', '--migration-id', s.id], {
    detached: true,
    stdio: 'ignore',
  });
  await new Promise<void>((ok, fail) => {
    child.once('spawn', ok);
    child.once('error', fail);
  });
  s.pid = child.pid;
  save(s);
  child.unref();
  return s;
}

export async function dataMigration(input: MigrationInput) {
  const { action, id, cli } = input;
  if (action === 'root') return { dataRoot: rootFor(input) };
  if (action === 'migrate-preview') return preview(input);
  if (action === 'migrate-status') {
    const s = current();
    if (input.source && s && ![s.original, s.source, s.target].includes(resolve(input.source)))
      return status();
    return status(s);
  }
  if (action === 'migrate-cancel') {
    const s = current();
    if (
      !s ||
      id !== s.id ||
      !['starting', 'quiescing', 'backing_up', 'copying', 'verifying'].includes(s.stage)
    )
      throw Error('cannot_cancel');
    writeControl('cancel.json', id);
    return status(s);
  }
  const release = await acquirePrivateFileLock(
    join(ensureControlDir(), 'operation.lock'),
    AbortSignal.timeout(3000),
  );
  try {
    const s = current();
    if (action === 'migrate') {
      if (s && (!['completed', 'failed', 'cancelled'].includes(s.stage) || s.pendingRuns.length || live(s)))
        throw Error('migration_unresolved');
      const p = resolvePlan(input);
      if (input.previewDigest !== p.previewDigest) throw Error('preview_changed');
      const nextId = randomUUID();
      return await launch(
        {
          id: nextId,
          original: p.original,
          source: p.source,
          sourceIno: p.sourceIno,
          parentIno: p.parentIno,
          target: p.target,
          stage: 'starting',
          bytes: 0,
          copiedBytes: 0,
          pendingRuns: [],
          worktrees: p.worktrees,
          wasRunning: false,
          backupIno: p.backupIno,
          ...(p.backup ? { backupPath: join(p.backup, 'shiploop-' + nextId + '.tar.gz') } : {}),
        },
        cli,
      );
    }
    if (!s || s.id !== id) throw Error('migration_id_mismatch');
    if (input.source && ![s.original, s.source, s.target].includes(resolve(input.source))) {
      throw Error('migration_source_mismatch');
    }
    if (action === '_worker' && s.pid === process.pid && s.stage === 'starting') {
      await work(s, cli);
      return s;
    }
    if (live(s)) return s;
    if (action === 'migrate-cleanup') return await cleanup(s, cli);
    if (action === 'migrate-resume') {
      if (committed(s) && s.stage === 'completed') {
        await resumeRuns(s.target, s.pendingRuns, () => save(s));
        return s;
      }
      return await launch(s, cli);
    }
    throw Error('invalid_action');
  } finally {
    release();
  }
}
