import { randomUUID } from 'node:crypto';
import { writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { deriveArtifactFinalRelativePath } from '../../../packages/core/src/ports/artifact-files.ts';
import { buildFeatureExecutionReport } from '../../../packages/core/src/application/feature-execution-report.ts';
import { createSqliteFeatureExecutionReportStore } from '../../../packages/core/src/adapters/sqlite/feature-execution-report-store.ts';
import { createSqliteFeatureDeliveryQueryStore } from '../../../packages/core/src/adapters/sqlite/feature-delivery-query-store.ts';
import { openSqliteStorageSession } from '../../../packages/core/src/adapters/sqlite/session.ts';
import { createRestrictedPrincipal } from '../../helpers/p02-2/principals.ts';
import { afterEach, expect, test } from 'vitest';
import { createQueryService } from '../../../packages/core/src/application/query-service.ts';
import { createConfigurationService } from '../../../packages/core/src/application/configuration-service.ts';
import { createSqliteQueryStore } from '../../../packages/core/src/adapters/sqlite/query-store.ts';
import { createSqliteStateStore } from '../../../packages/core/src/adapters/sqlite/state-store.ts';
import { createSqliteArtifactStore } from '../../../packages/core/src/adapters/sqlite/artifact-store.ts';
import { createArtifactFileStore } from '../../../packages/core/src/adapters/fs/artifact-files.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../packages/core/src/ports/runtime-capabilities.ts';
import { computeDataRootIdentity } from '../../../packages/core/src/ports/path-service.ts';
import { reportAttempt, reportSettlement, reportSecondRun, reportDatabaseSnapshot, reportVerification, reportOperation, reportArtifact, HASH } from '../../helpers/p03-10/report-fixture.ts';
import { openBudgetFixture, BUDGET, NOW, type BudgetFixture } from '../../helpers/p03-3/budget-fixture.ts';

const fixtures: BudgetFixture[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); });
async function fixture() {
  const f = await openBudgetFixture(BUDGET, [1, 2, 3].map(n => ({
    id: `t-${n}`, title: `Task ${n}`, acceptance: { criteria: ['report completeness'] }, dependsOn: [],
  })));
  fixtures.push(f);
  return f;
}
function queries(f: BudgetFixture) {
  const store = createSqliteQueryStore(f.session);
  const stateStore = createSqliteStateStore(f.session);
  return createQueryService({
    projectReads: store, snapshots: store, eventReads: store, stateStore,
    configurationService: createConfigurationService({ stateStore, capabilityCatalog: createStaticRuntimeCapabilityCatalog([]) }),
    planReads: store, executionBudgetReads: store, scheduleReads: store, workspaceReads: store,
    workSessionReads: store, taskEvidenceReads: store, gitOperationReads: store,
    featureDeliveryReads: store, featureReportReads: store, executionControlReads: store,
    artifacts: createSqliteArtifactStore(f.session), artifactFiles: createArtifactFileStore({ dataRoot: f.box.dataRoot }),
    dataRootIdentity: computeDataRootIdentity(f.box.dataRoot), nowUtcMs: () => NOW,
  });
}

test('[case:all-tasks-read-only] complete report preserves all Tasks and independent completion axes without writes', async () => {
  const f = await fixture();
  const before = reportDatabaseSnapshot(f);
  const q = queries(f);
  const input = { projectId: f.projectId, featureId: f.featureId };
  const report = await q.getFeatureReport(f.owner, input);
  expect(report.tasks.map(t => t.current.taskId)).toEqual(['t-1', 't-2', 't-3']);
  expect(report.tasks.every(t => t.attempts.length === 0)).toBe(true);
  expect(report.axes.tasks.total).toBe(3);
  expect(report.outcome.status).not.toBe('completed');
  expect(await q.getFeatureReport(f.owner, input)).toEqual(report);
  expect(reportDatabaseSnapshot(f)).toEqual(before);
  f.session.database.prepare("UPDATE tasks SET status = 'passed'").run();
  const passed = await queries(f).getFeatureReport(f.owner, input);
  expect(passed.axes.tasks.allPassed).toBe(true);
  expect(passed.outcome.status).not.toBe('completed');
});

test('historical primary model is recovered only from verified same-task frozen input', async () => {
  const f = await fixture();
  const runId = (await f.start()).runId!;
  const body = { projectId: f.projectId, featureId: f.featureId, taskId: 't-1',
    task: { executionConfig: { runtime: 'fake', provider: 'historic-provider', model: 'historic-model' } } };
  const attempt = reportAttempt(f, { id: 'historical-model', runId, snapshotBody: body });
  reportSettlement(f, attempt);
  const foreign = reportAttempt(f, { id: 'foreign-model', taskId: 't-2', runId, snapshotBody: body });
  reportSettlement(f, foreign);
  const before = reportDatabaseSnapshot(f);
  const report = await queries(f).getFeatureReport(f.owner, { projectId: f.projectId, featureId: f.featureId });
  expect(report.tasks.find(t => t.current.taskId === 't-1')?.attempts[0]?.resultEvidence?.routing?.selected)
    .toEqual({ runtime: 'fake', provider: 'historic-provider', model: 'historic-model', source: 'input_snapshot' });
  expect(report.tasks.find(t => t.current.taskId === 't-2')?.attempts[0]?.resultEvidence?.routing?.selected).toBeFalsy();
  expect(report.usage.dimensions.some(item => item.model === 'historic-model')).toBe(true);
  expect(reportDatabaseSnapshot(f)).toEqual(before);
});

test('[case:artifact-prefix-index] locator ranges use a covering scope index and preserve exact evidence ownership', async () => {
  const f = await fixture();
  const runId = (await f.start()).runId!;
  const attempt = reportAttempt(f, { id: 'prefix-a', runId });
  reportArtifact(f, 'owned-locator', `attempts/${attempt.id}/owned.json`);
  reportArtifact(f, 'neighbor-locator', `attempts/${attempt.id}0/foreign.json`);
  const prefix = `attempts/${attempt.id}/`;
  const plan = f.session.database.prepare(`EXPLAIN QUERY PLAN SELECT * FROM artifacts
    WHERE project_id = ? AND storage_locator >= ? AND storage_locator < ?`).all(
      f.projectId, prefix, prefix.slice(0, -1) + '0');
  expect(plan.map(row => (row as {detail: string}).detail).join(' ')).toMatch(
    /artifacts_project_locator_index.*storage_locator>\?.*storage_locator<\?/);
  const report = await queries(f).getFeatureReport(f.owner, { projectId: f.projectId, featureId: f.featureId });
  expect(report.evidence.some(row => row.artifactId === 'owned-locator')).toBe(true);
  expect(report.evidence.some(row => row.artifactId === 'neighbor-locator')).toBe(false);
});

test('[case:history-evidence-timing] cross-Run histories, overlapping Sessions, operations and partial metrics stay independent', async () => {
  const f = await fixture();
  const firstRun = (await f.start()).runId!;
  const run2 = reportSecondRun(f, firstRun);
  const first = reportAttempt(f, { id: 'a-1', runId: firstRun });
  reportSettlement(f, first);
  reportAttempt(f, { id: 'a-2', runId: run2, number: 2, status: 'succeeded', previousAttemptId: first.id });
  reportAttempt(f, { id: 'a-cancel', taskId: 't-2', runId: firstRun, status: 'cancelled', session: false });
  reportAttempt(f, { id: 'a-interrupted', taskId: 't-3', runId: run2, status: 'interrupted' });
  f.session.database.prepare("UPDATE tasks SET status = 'passed' WHERE id = 't-1'").run();
  f.session.database.prepare(`INSERT INTO sessions (id, created_at, updated_at, project_id, parent_session_id,
    kind, purpose, runtime, adapter_version, status, execution_stage, input_ref, last_activity_at, started_at, ended_at)
    VALUES ('child-session', ?, ?, ?, ?, 'work', 'review', 'fake', '1', 'ended', 'runtime', ?, ?, ?, ?)`)
    .run(NOW, NOW, f.projectId, first.sessionId, first.snapshot.artifactId, NOW + 100, NOW + 20, NOW + 100);
  reportVerification(f, first, 'verify-final');
  reportOperation(f, run2);
  for (let n = 0; n < 130; n++) f.session.database.prepare(`INSERT INTO task_approval_items (id, created_at, updated_at, project_id, feature_id, task_id,
    kind, description, responsible_party, plan_digest, artifact_refs, created_by)
    VALUES (?, ?, ?, ?, ?, 't-2', 'block', ?, 'owner', ?, '[]', 'owner')`)
    .run(`approval-${String(n).padStart(3, '0')}`, NOW, NOW, f.projectId, f.featureId, `needs decision ${n}`, HASH);
  for (let n = 0; n < 35; n++) f.session.database.prepare(`INSERT INTO attempt_notification_diagnostics
    (id, project_id, attempt_id, notification_digest, reason, occurred_at)
    VALUES (?, ?, ?, ?, 'stale_execution_identity', ?)`)
    .run(`diag-${String(n).padStart(3, '0')}`, f.projectId, first.id, n.toString(16).padStart(64, '0'), NOW);
  const before = reportDatabaseSnapshot(f);
  const report = await queries(f).getFeatureReport(f.owner, { projectId: f.projectId, featureId: f.featureId });
  expect(report.counts).toEqual({ tasks: 3, runs: 2, attempts: 4, sessions: 4, operations: 1 });
  const task = report.tasks.find(t => t.current.taskId === 't-1')!;
  expect(task.current.status).toBe('passed');
  expect(task.latestAttempt?.id).toBe('a-2');
  expect(task.cumulative).toMatchObject({ attempts: 2, reworks: 1, byStatus: { failed: 1, succeeded: 1 } });
  expect(task.attempts[0]).toMatchObject({ executionStage: 'runtime', exitCode: 1, signal: 'SIGTERM', durationMs: 100,
    runtimeDurationMs: 75, usage: { basis: 'synthetic', inputTokens: 23, outputTokens: null, costMicros: null, cacheReadTokens: null },
    sessionIds: ['a-1-session', 'child-session'], completeness: 'partial' });
  // SQLite bounds persisted notification diagnostics to 32 per Attempt.
  expect(task.attempts[0].diagnostics).toHaveLength(32);
  expect(report.tasks[1].cumulative.byStatus.cancelled).toBe(1);
  expect(report.tasks[1].attempts[0]).toMatchObject({ sessionId: null, completeness: 'partial', signal: null,
    usage: { inputTokens: null, outputTokens: null, costMicros: null } });
  expect(report.tasks[2].cumulative.byStatus.interrupted).toBe(1);
  expect(report.verifications).toHaveLength(1);
  expect(report.verifications[0].checks[0]).toMatchObject({ signal: 'SIGTERM', exitCode: null });
  expect(report.axes.approval.items).toHaveLength(130);
  expect(report.operations[0]).toMatchObject({ operationId: 'op-report', status: 'pending' });
  expect(report.outcome.status).not.toBe('completed');
  expect(report.timing).toMatchObject({ cumulativeSessionMs: 380, wallClockMs: 100, totalSessions: 4 });
  expect(report.evidence.filter(e => e.artifactId === first.snapshot.artifactId)).toHaveLength(1);
  expect(await queries(f).getFeatureReport(f.owner, { projectId: f.projectId, featureId: f.featureId })).toEqual(report);
  expect(reportDatabaseSnapshot(f)).toEqual(before);
});

test('[case:child-session-ownership] unbound Work children inherit the resumed Attempt without crossing Chat edges', async () => {
  const f = await fixture();
  const runId = (await f.start()).runId!;
  const original = reportAttempt(f, { id: 'original', runId });
  const resumed = reportAttempt(f, { id: 'resumed', runId, number: 2, parentSessionId: original.sessionId });
  const insert = f.session.database.prepare(`INSERT INTO sessions
    (id, created_at, updated_at, project_id, parent_session_id, kind, purpose, runtime, adapter_version,
      status, execution_stage, input_ref, last_activity_at, started_at, ended_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'fake', '1', 'ended', 'runtime', ?, ?, ?, ?)`);
  const child = (id: string, parent: string, kind: 'work' | 'chat', purpose: 'review' | 'chat') =>
    insert.run(id, NOW, NOW, f.projectId, parent, kind, purpose, resumed.snapshot.artifactId, NOW + 100, NOW, NOW + 100);
  child('review-child', resumed.sessionId!, 'work', 'review');
  child('review-grandchild', 'review-child', 'work', 'review');
  child('chat-child', resumed.sessionId!, 'chat', 'chat');
  child('work-behind-chat', 'chat-child', 'work', 'review');
  const sessions = createSqliteFeatureExecutionReportStore(f.session)
    .readFeatureExecutionReportView(f.projectId, f.featureId)!.sessions;
  expect(sessions.map(row => [row.session.id, row.attemptId])).toEqual([
    ['original-session', 'original'], ['resumed-session', 'resumed'],
    ['review-child', 'resumed'], ['review-grandchild', 'resumed'],
  ]);
});

test('[case:pages-and-missing] exhausts keyset pages and retains missing or foreign evidence', async () => {
  const f = await fixture();
  const runId = (await f.start()).runId!;
  for (let n = 1; n <= 130; n++) reportAttempt(f, { id: `page-${String(n).padStart(3, '0')}`, runId, number: n, session: false,
    ...(n === 2 ? { previousAttemptId: 'page-001', failureEvidenceId: 'lost-evidence' } : {}) });
  const bad = reportAttempt(f, { id: 'bad-evidence', taskId: 't-2', runId });
  reportAttempt(f, { id: 'open-session', taskId: 't-3', runId, status: 'interrupted', end: null });
  reportSettlement(f, bad, { identity: { projectId: f.projectId, attemptId: 'page-001' } });
  const before = reportDatabaseSnapshot(f);
  const q = queries(f);
  const input = { projectId: f.projectId, featureId: f.featureId };
  const report = await q.getFeatureReport(f.owner, input);
  expect(report.counts.attempts).toBe(132);
  expect(report.tasks[0].cumulative.attempts).toBe(130);
  expect(report.tasks[0].latestAttempt?.id).toBe('page-130');
  expect(report.tasks[0].attempts[1].evidence).toContainEqual({ artifactId: 'lost-evidence', availability: 'missing', artifact: null });
  expect(report.tasks[1].attempts[0].issues).toContain('result_evidence_identity_mismatch');
  expect(report.tasks[1].attempts[0].resultEvidence).toBeNull();
  expect(report.completeness).toBe('partial');
  expect(report.timing.wallClockMs).toBeNull();
  expect(report.timing.cumulativeSessionMs).toBe(100);
  expect(report.timing.completeness).toBe('partial');
  expect(await q.getFeatureReport(f.owner, input)).toEqual(report);
  expect(reportDatabaseSnapshot(f)).toEqual(before);
});

test('[case:snapshot-and-dedup] WAL writer cannot mix facts into a paged snapshot; repeated association IDs count once', async () => {
  const f = await fixture();
  const runId = (await f.start()).runId!;
  reportAttempt(f, { id: 'a-original', runId });
  reportOperation(f, runId);
  const writer = openSqliteStorageSession({ path: f.box.dbPath });
  try {
    const base = createSqliteFeatureDeliveryQueryStore(f.session);
    const store = createSqliteFeatureExecutionReportStore(f.session, {
      readFeatureDeliveryView(projectId, featureId) {
        const captured = base.readFeatureDeliveryView(projectId, featureId);
        const row = writer.database.prepare<[], Record<string, string | number | null>>('SELECT * FROM attempts').get()!;
        const added = { ...row, id: 'a-concurrent', number: 2, execution_version: 2, session_id: null };
        writer.database.prepare(`INSERT INTO attempts (${Object.keys(added).join(',')}) VALUES (${Object.keys(added).map(() => '?').join(',')})`).run(...Object.values(added));
        writer.database.prepare("UPDATE runs SET status = 'failed' WHERE id = ?").run(runId);
        return captured;
      },
    });
    const captured = store.readFeatureExecutionReportView(f.projectId, f.featureId)!;
    expect(captured.attempts.map(a => a.attempt.id)).toEqual(['a-original']);
    expect(captured.runs[0].status).toBe('queued');
    const next = createSqliteFeatureExecutionReportStore(f.session).readFeatureExecutionReportView(f.projectId, f.featureId)!;
    expect(next.attempts).toHaveLength(2);
    expect(next.runs[0].status).toBe('failed');
    const duplicated = { ...captured,
      delivery: { ...captured.delivery, tasks: [...captured.delivery.tasks, ...captured.delivery.tasks] },
      attempts: [...captured.attempts, ...captured.attempts], sessions: [...captured.sessions, ...captured.sessions],
      runs: [...captured.runs, ...captured.runs], operations: [...captured.operations, ...captured.operations],
      artifacts: [...captured.artifacts, ...captured.artifacts], artifactIds: [...captured.artifactIds, ...captured.artifactIds] };
    expect(buildFeatureExecutionReport(duplicated)).toEqual(buildFeatureExecutionReport(captured));
  } finally { writer.close(); }
});

test('[case:usage-efficiency-report] Feature/Task 报告接入归一化用量、维度汇总与效率诊断', async () => {
  const f = await fixture();
  const runId = (await f.start()).runId!;
  const failed = reportAttempt(f, { id: 'usage-failed', runId });
  reportSettlement(f, failed, { execution: { result: { schemaVersion: 1, terminal: 'failed', reason: 'process', exitCode: 17, signal: 'SIGTERM', durationMs: 75,
    usage: { basis: 'reported', inputTokens: 20, outputTokens: 5, costUsdMicros: null, cacheReadTokens: 10,
      cacheWriteTokens: 0, cacheReadIncludedInInput: true, cacheWriteIncludedInInput: true,
      coverage: 'reported', completeness: 'complete', accounting: 'incremental', sourceRefs: ['usage-failed'] }, lastEventSequence: 3 }, failure: null } });
  const succeeded = reportAttempt(f, { id: 'usage-succeeded', runId, number: 2, status: 'failed', previousAttemptId: failed.id, start: NOW + 200, end: NOW + 350 });
  reportSettlement(f, succeeded, { execution: { result: { schemaVersion: 1, terminal: 'failed', reason: 'process', exitCode: 0, signal: null, durationMs: 125,
    usage: null, lastEventSequence: 4 }, failure: null } });
  f.session.database.prepare('UPDATE attempts SET usage_summary = ? WHERE id = ?').run(JSON.stringify({ schemaVersion: 1, inputTokens: 30, outputTokens: 7, costMicros: null, currency: null }), succeeded.id);
  const before = reportDatabaseSnapshot(f);
  const report = await queries(f).getFeatureReport(f.owner, { projectId: f.projectId, featureId: f.featureId }) as any;
  const repeated = await queries(f).getFeatureReport(f.owner, { projectId: f.projectId, featureId: f.featureId }) as any;
  expect(repeated).toEqual(report);
  expect(reportDatabaseSnapshot(f)).toEqual(before);
  expect(report.usage.feature.aggregate.totals).toMatchObject({ inputTokens: 50, outputTokens: 12, costUsdMicros: null });
  expect(report.usage.feature.aggregate.cache.reason).toBe('unknown_semantics');
  expect(report.usage.dimensions).toEqual(expect.arrayContaining([
    expect.objectContaining({ runtime: 'fake', provider: 'unknown', model: 'unknown', calls: 2, sessions: 2,
      cumulativeDurationMs: 250, wallClockDurationMs: 350 }),
  ]));
  const task = report.tasks.find((row: any) => row.current.taskId === 't-1');
  expect(task.usage.aggregate.totals.inputTokens).toBe(50);
  expect(task.attempts.map((row: any) => row.id)).toEqual(['usage-failed', 'usage-succeeded']);
  expect(task.attempts[0].usage.inputTokens).toBe(20);
  expect(task.attempts[1].usage.inputTokens).toBe(30);
  expect(report.efficiency.facts).toHaveLength(2);
  expect(report.efficiency.timing.cumulativeMs).toBe(250);
});

test('[case:report-authorization] report requires project.read and folds missing/cross-project targets', async () => {
  const f = await fixture();
  const q = queries(f);
  const input = { projectId: f.projectId, featureId: f.featureId };
  const before = reportDatabaseSnapshot(f);
  const noRead = createRestrictedPrincipal({ capabilities: ['events.read'], projectScope: { kind: 'all' } });
  const hidden = createRestrictedPrincipal({ capabilities: ['project.read'], projectScope: { kind: 'allowlist', projectIds: [randomUUID()] } });
  await expect(q.getFeatureReport(noRead, input)).rejects.toMatchObject({ code: 'forbidden' });
  await expect(q.getFeatureReport(hidden, input)).rejects.toMatchObject({ code: 'forbidden' });
  await expect(q.getFeatureReport(f.owner, { ...input, featureId: 'missing-feature' })).rejects.toMatchObject({ code: 'not_found' });
  await expect(q.getFeatureReport(f.owner, { ...input, projectId: randomUUID() })).rejects.toMatchObject({ code: 'not_found' });
  await expect(q.getFeatureReport(f.owner, { ...input, principalId: 'local-owner' })).rejects.toMatchObject({ code: 'invalid_input' });
  expect(reportDatabaseSnapshot(f)).toEqual(before);
});

test('[case:artifact-integrity] corrupt and absent bodies remain partial records; launch rejection needs no Session', async () => {
  const f = await fixture();
  const runId = (await f.start()).runId!;
  const corrupted = reportAttempt(f, { id: 'corrupt-result', runId });
  const absent = reportAttempt(f, { id: 'absent-result', runId, taskId: 't-2' });
  const corruptRef = reportSettlement(f, corrupted);
  const absentRef = reportSettlement(f, absent);
  const path = (artifactId: string) => join(f.box.dataRoot, deriveArtifactFinalRelativePath({ projectId: f.projectId, artifactId }));
  writeFileSync(path(corruptRef.artifactId), 'corrupt body');
  unlinkSync(path(absentRef.artifactId));
  const rejected = reportAttempt(f, { id: 'not-started', runId, taskId: 't-3', status: 'cancelled', session: false });
  reportArtifact(f, 'launch-rejected', `attempts/${rejected.id}/launch-rejection.json`, {
    schemaVersion: 1, kind: 'runtime-not-started',
    identity: { projectId: f.projectId, attemptId: rejected.id, executionVersion: 1, owner: 'owner-report', hostInstanceId: 'host-report' },
    taskId: rejected.taskId, runId, failure: { kind: 'permission', reason: 'launch_rejected' },
    recording: { complete: false, gaps: ['runtime_not_started'] },
  }, 'runtime-settlement');
  const before = reportDatabaseSnapshot(f);
  const report = await queries(f).getFeatureReport(f.owner, { projectId: f.projectId, featureId: f.featureId });
  expect(report.counts.attempts).toBe(3);
  // 缺失与损坏分别可诊断：删除 → body_missing；篡改 → body_corrupt；均不伪造 complete。
  expect(report.tasks[0].attempts[0].issues).toContain('result_evidence_body_corrupt');
  expect(report.tasks[1].attempts[0].issues).toContain('result_evidence_body_missing');
  for (const task of report.tasks.slice(0, 2)) {
    expect(task.attempts[0].completeness).toBe('partial');
    expect(task.attempts[0].runtimeDurationMs).toBeNull();
  }
  expect(report.tasks[2].attempts[0]).toMatchObject({ sessionId: null, completeness: 'partial',
    resultEvidence: { kind: 'runtime-not-started', failure: { reason: 'launch_rejected' } } });
  expect(reportDatabaseSnapshot(f)).toEqual(before);
});
