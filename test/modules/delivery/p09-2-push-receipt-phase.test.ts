import { expect, it, onTestFinished } from 'vitest';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { progressFactsDatabase } from '../../helpers/progress-facts-fixture.ts';
import { createTempSandbox } from '../../helpers/temp-sandbox.ts';
import { git } from '../../helpers/git-repo.ts';
import { autoPushVerifiedCommit } from '../../../packages/core/src/adapters/sqlite/auto-push.ts';
import { createGitCommitDriver } from '../../../packages/core/src/adapters/fs/git-commit-driver.ts';
import { createExecutionProgressLog } from '../../../packages/core/src/adapters/sqlite/execution-progress.ts';
import { createStructuredLogger } from '../../../packages/core/src/application/structured-log.ts';
import type { StructuredLogRecord } from '../../../packages/core/src/ports/structured-log.ts';

it('[case:push-bare-remote-reopen] real local push, lost acknowledgement and SQLite reopen preserve one write and replay identity', async () => {
  const box = createTempSandbox('push-phase-');
  onTestFinished(() => box.cleanup());
  const repo = join(box.path, 'repo'), remote = join(box.path, 'remote.git');
  git(['init', repo], box.path); git(['init', '--bare', remote], box.path);
  writeFileSync(join(repo, 'source.ts'), 'export const value = 1;\n');
  git(['add', 'source.ts'], repo);
  git(['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'verified fixture'], repo);
  git(['remote', 'add', 'origin', remote], repo);
  const commit = git(['rev-parse', 'HEAD'], repo).trim(), branch = git(['branch', '--show-current'], repo).trim();
  const op = randomUUID(), path = join(box.path, 'facts.db');
  let db = progressFactsDatabase(path);
  onTestFinished(() => { if (db.open) db.close(); });
  db.exec(`ALTER TABLE attempts ADD COLUMN execution_version INTEGER DEFAULT 1;
    CREATE TABLE git_operations(id TEXT,project_id TEXT,feature_id TEXT,run_id TEXT,attempt_id TEXT,revision INTEGER,
      operation_type TEXT,status TEXT,actual_commit TEXT,duration_ms INTEGER,reason_code TEXT,receipt TEXT,execution_version INTEGER,verification_refs TEXT);
    CREATE TABLE git_pushes(operation_id TEXT PRIMARY KEY,project_id TEXT,run_id TEXT,boundary TEXT,remote TEXT,remote_digest TEXT,
      branch TEXT,commit_sha TEXT,status TEXT,created_at INTEGER,updated_at INTEGER);
    CREATE TABLE attempt_notifications(id TEXT,project_id TEXT,attempt_id TEXT,notification_id TEXT,request_digest TEXT,receipt TEXT,
      UNIQUE(attempt_id,notification_id));`);
  db.prepare(`INSERT INTO git_operations VALUES(?,'p','f','old','old-attempt',2,'task_commit','succeeded',?,20,NULL,?,1,'[]')`)
    .run(op, commit, JSON.stringify({ schemaVersion: 1, operationId: op, status: 'succeeded', actualCommit: commit, durationMs: 20, reasonCode: null }));
  const session = { get database() { return db; }, transactWrite<T>(_op: string, cb: () => T) { return db.transaction(cb)(); } } as any;
  const driver = createGitCommitDriver({ confirmProcessIdentity: async p => ({ launchId: p.launchId }) }).open({
    repositoryBindingId: 'binding', repositoryBindingRevision: 1, repoIdentity: 'repo', canonicalPath: repo,
    gitCommonDir: join(repo, '.git'), branch, baseCommit: commit,
  }, () => {});
  let pushes = 0;
  const input = { session, projectId: 'p', runId: 'old', operationId: op, boundary: 'task' as const, branch, commit,
    policy: { auto_push: true }, assertCurrent() {}, driver: { ...driver, async pushCommit(...args: [string, string, string]) {
      pushes++; await driver.pushCommit!(...args);
    } } };
  const records: StructuredLogRecord[] = [];
  const options = { session, dataRoot: join(box.path, 'data'), streamId: 'root',
    logger: createStructuredLogger({ sink: { write(v) { records.push(v); } } }) };
  let log = createExecutionProgressLog(options);
  try {
    db.exec(`CREATE TRIGGER fail_receipt BEFORE UPDATE ON git_pushes WHEN NEW.status='succeeded'
      BEGIN SELECT RAISE(ABORT,'lost acknowledgement'); END;`);
    await expect(autoPushVerifiedCommit(input)).rejects.toThrow();
    log.tick();
    const pending = records.filter(v => v.event === 'execution.progress.git_push_completed');
    expect(pending.length).toBeGreaterThan(0);
    expect(pending.every(v => v.status !== 'succeeded')).toBe(true);
    expect(git(['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], repo)).toContain(commit);
    log.close(); db.exec('DROP TRIGGER fail_receipt'); db.close();
    // Reopen the same persistent SQLite facts without recreating tables or replaying Git.
    const { default: Database } = await import('better-sqlite3'); db = new Database(path);
    await autoPushVerifiedCommit({ ...input, driver: { ...input.driver, async pushCommit() { throw Error('must not push during reconciliation'); } } });
    records.length = 0; log = createExecutionProgressLog(options); log.tick();
    const done = records.find(v => v.event === 'execution.progress.git_push_completed' && v.status === 'succeeded')!;
    expect(done).toMatchObject({ runId: 'old', attemptId: 'old-attempt' });
    expect(done).not.toHaveProperty('durationMs');
    log.close(); records.length = 0; log = createExecutionProgressLog(options); log.tick();
    expect(records.find(v => v.event === done.event && v.status === 'succeeded')!.eventId).toBe(done.eventId);
    expect(pushes).toBe(1);
    await autoPushVerifiedCommit(input); expect(pushes).toBe(1);
  } finally { log.close(); if (db.open) db.close(); }
}, 60000);
