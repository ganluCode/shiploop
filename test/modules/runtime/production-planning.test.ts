import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, expect, it, vi } from 'vitest';
import { openF007Fixture, F007_NOW_BASE } from '../../helpers/planning/p05-1-f007-fixture.ts';
import { randomUUID } from 'node:crypto';
import { createArtifactVerifier } from '../../../packages/core/src/application/artifact-verify.ts';
import { createExecutionPreflight } from '../../../packages/core/src/adapters/execution-preflight.ts';
import { createSqliteProjectProfileStore } from '../../../packages/core/src/adapters/sqlite/project-profile-store.ts';
import { withKnowledgeHost } from '../../helpers/host/knowledge-fixture.ts';
import { criterionId } from '../../../packages/core/src/application/design-bindings.ts';

const legacy = vi.hoisted(() => ({ interrupt: false }));
vi.mock('../../../packages/core/src/application/node-task-verification.js', async importOriginal => {
  const original = await importOriginal<typeof import('../../../packages/core/src/application/node-task-verification.js')>();
  const { StorageError } = await import('../../../packages/core/src/ports/errors.js');
  return { ...original, createNodeTaskVerificationExecutor(...args: Parameters<typeof original.createNodeTaskVerificationExecutor>) {
    const executor = original.createNodeTaskVerificationExecutor(...args);
    return { ...executor, async start(input: Parameters<typeof executor.start>[0]) {
      if (legacy.interrupt && input.operation === 'TaskVerification.local') {
        legacy.interrupt = false;
        throw new StorageError('conflict', 'TaskVerification.execute', 'Legacy review interrupted',
          { details: { reason: 'design_review_evidence_missing' } });
      }
      return executor.start(input);
    } };
  } };
});

beforeAll(() => { execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-b', 'packages/core/tsconfig.json', 'packages/host/tsconfig.json'], { timeout: 60000 }); }, 65000);

it.each(['legacy', 'managed', 'recovery'] as const)('production Pi planning and managed design verification: %s', async scenario => {
  const mode = scenario === 'legacy' ? 'legacy' : 'managed';
  legacy.interrupt = scenario === 'recovery';
  const root = mkdtempSync(join(tmpdir(), 'production-planner-'));
  let fixture: Awaited<ReturnType<typeof openF007Fixture>> | undefined;
  let requests = 0;
  let coding = false;
  let turn = 0;
  const requirements = ['[design:design.md] reject invalid schema', '[design:zz-边界.md] enforce limits',
    '[design:repository/docs/api.md] reject incompatible versions'];
  const implementations = ['Number.isInteger(n)', 'n <= 5', 'version === 1'];
  const assertions = ['assert(!valid(1.5,1))', 'assert(!valid(6,1))', 'assert(!valid(1,2))'];
  let submittedMessages = '';
  let declaredTools: string[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', bytes => chunks.push(bytes));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const tools = body.tools?.map((t: { function: { name: string } }) => t.function.name) ?? [];
      declaredTools = tools;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = (delta: unknown, finish_reason: string | null) => response.write(`data: ${JSON.stringify({
        id: `planning-${requests}`, object: 'chat.completion.chunk', created: 1, model: 'model',
        choices: [{ index: 0, delta, finish_reason }],
        ...(finish_reason ? { usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } } : {}),
      })}\n\n`);
      if (coding) {
        const paths = ['prd/feature.md', 'design.md', 'repository/docs/api.md', 'zz-边界.md'];
        const fixed = turn >= 7;
        const step = fixed ? turn - 7 : turn;
        const call = (name: string, args: unknown) => {
          event({ role: 'assistant', tool_calls: [{ index: 0, id: 'coding-' + turn, type: 'function',
            function: { name, arguments: JSON.stringify(args) } }] }, null);
          event({}, 'tool_calls');
        };
        if (step < paths.length) call('read_project_document', { path: paths[step] });
        else if (step === 4) {
          expect(JSON.stringify(body.messages)).toContain('FROZEN_SCHEMA');
          expect(JSON.stringify(body.messages)).not.toContain('# UPDATED');
          call('write_file', { path: 'schema.cjs', content: fixed
            ? 'module.exports = (n, version) => ' + implementations.join(' && ') : 'module.exports = () => true' });
        } else if (step === 5) call('write_file', { path: 'schema.test.cjs',
          content: "const assert = require('node:assert'), valid = require('./schema.cjs'); module.exports=[]; assert(valid(2,1));\n"
            + (fixed ? assertions.map((assertion, i) => assertion + '; module.exports.push("design:' + criterionId(requirements[i]) + '");').join('\n') : '') });
        else if (fixed && step < 9) call('review_design', { index: step - 5, status: 'pass', reason: requirements[step - 6],
          implementation: 'schema.cjs', excerpt: step === 7 ? '&& n <= 5' : implementations[step - 6],
          test: 'schema.test.cjs', assertion: assertions[step - 6] });
        else { event({ role: 'assistant', content: 'done' }, null); event({}, 'stop'); }
        turn++;
        response.end('data: [DONE]\n\n');
        return;
      }
      if (mode === 'managed') {
        const system = JSON.stringify(body.messages.filter((message: { role: string }) => message.role === 'system'));
        expect(system).toContain('prd/feature.md');
        expect(system).toContain('design.md');
        expect(system).toContain('ui/详情.md');
        expect(system).toContain('repository/docs/api.md');
        expect(system).not.toContain('API_VERSION');
        expect(system).not.toContain('OPTIONAL_UI');
        expect(system).not.toContain('FROZEN_SCHEMA');
        expect(system).not.toContain('ORIGINAL_MANAGED_PRD');
        expect(system).not.toContain('CHANGED_MANAGED_PRD');
      }
      ++requests;
      if (mode === 'managed' && requests === 1) {
        event({ role: 'assistant', tool_calls: [{ index: 0, id: 'read-prd', type: 'function',
          function: { name: 'read_project_document', arguments: JSON.stringify({ path: 'prd/feature.md' }) } }] }, null);
        event({}, 'tool_calls');
      } else if (mode === 'managed' && requests === 2) {
        event({ role: 'assistant', tool_calls: [{ index: 0, id: 'read-design', type: 'function',
          function: { name: 'read_project_document', arguments: JSON.stringify({ path: 'design.md' }) } }] }, null);
        event({}, 'tool_calls');
      } else if (mode === 'managed' && requests === 3) {
        event({ role: 'assistant', tool_calls: [{ index: 0, id: 'read-api', type: 'function',
          function: { name: 'read_project_document', arguments: JSON.stringify({ path: 'repository/docs/api.md' }) } }] }, null);
        event({}, 'tool_calls');
      } else if (mode === 'managed' && requests >= 4 && requests <= 6) {
        event({ role: 'assistant', tool_calls: [{ index: 0, id: 'page-' + requests, type: 'function',
          function: { name: 'search_project_documents', arguments: JSON.stringify({ query: 'late-design-needle', cursor: (requests - 4) * 64 }) } }] }, null);
        event({}, 'tool_calls');
      } else if (mode === 'managed' && requests === 7) {
        expect(JSON.stringify(body.messages)).toContain('zz-边界.md');
        event({ role: 'assistant', tool_calls: [{ index: 0, id: 'read-late', type: 'function',
          function: { name: 'read_project_document', arguments: JSON.stringify({ path: 'zz-边界.md' }) } }] }, null);
        event({}, 'tool_calls');
      } else if (requests === (mode === 'managed' ? 8 : 1)) {
        if (mode === 'managed') expect(JSON.stringify(body.messages)).toContain('ORIGINAL_MANAGED_PRD');
        const candidate = JSON.parse(fixture!.candidateBody());
        if (mode === 'managed') {
          expect(JSON.stringify(body.messages)).toContain('FROZEN_SCHEMA');
          expect(JSON.stringify(body.messages)).toContain('API_VERSION');
          expect(JSON.stringify(body.messages)).toContain('LIMIT_BODY');
          candidate.plan.tasks[0].acceptance.criteria.push({ documentPath: 'design.md', requirement: 'reject invalid schema' }, ...requirements.slice(1));
        }
        if (mode === 'managed') {
          const criteria = candidate.plan.tasks.flatMap((task: { acceptance: { criteria: string[] } }) => task.acceptance.criteria);
          candidate.plan.tasks = [{ id: 't-1', title: '实现设计', acceptance: { criteria }, dependsOn: [] }];
          candidate.taskVerification = [{ ...candidate.taskVerification[0], taskId: 't-1' }];
        }
        event({ role: 'assistant', tool_calls: [{ index: 0, id: 'planning-submit-1', type: 'function',
          function: { name: 'planning_candidate_submit', arguments: JSON.stringify({ candidate: JSON.stringify(candidate) }) } }] }, null);
        event({}, 'tool_calls');
      } else {
        submittedMessages = JSON.stringify(body.messages.filter((message: { role: string }) => message.role === 'tool'));
        event({ role: 'assistant', content: '候选已提交，等待人工审阅。' }, null);
        event({}, 'stop');
      }
      response.end('data: [DONE]\n\n');
    });
  });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    mkdirSync(join(root, 'pi'), { mode: 0o700 });
    writeFileSync(join(root, 'pi/auth.json'), JSON.stringify({ provider: { type: 'api_key', key: 'offline-key' } }), { mode: 0o600 });
    writeFileSync(join(root, 'pi/runtime.json'), JSON.stringify({ schemaVersion: 1, providers: [{ id: 'provider', models: ['model'],
      custom: { api: 'openai-completions', baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
        contextWindow: 128000, maxTokens: 8192, reasoning: false } }] }), { mode: 0o600 });
    const built = await import(new URL('../../../packages/host/dist/runtime/production-pi.js', import.meta.url).href);
    const options = await built.productionPiOptions(root);
    fixture = await openF007Fixture({ prefix: 'production-planning-', workRuntimeFactory: options.workRuntimeFactory,
      ...(mode === 'managed' ? { managedPrd: '# ORIGINAL_MANAGED_PRD\n设计：`../design.md`', managedDesign: '# FROZEN_SCHEMA' } : {}),
      verifyDelivery: mode === 'managed', skipSeedWorkspace: mode === 'managed',
      plannerCredentialRef: 'credential://pi/provider', runTimeLimitMs: 60000 });
    if (mode === 'managed') {
      const location = await fixture.core.managedDocuments.locations(fixture.box.localOwner(), fixture.projectId);
      writeFileSync(join(location.workingDirectory, 'prd/feature.md'), '# CHANGED_MANAGED_PRD');
      for (let i = 0; i < 130; i++) writeFileSync(join(location.workingDirectory, 'f' + i + '.md'), '# irrelevant');
      writeFileSync(join(location.workingDirectory, 'zz-边界.md'), '# Boundary\nlate-design-needle LIMIT_BODY');
    }
    await fixture.core.workExecution.scan();
    await expect.poll(() => fixture!.query('SELECT status FROM runs WHERE id=?', fixture!.planningRunId).status, { timeout: 30000 })
      .toMatch(/^(succeeded|failed|paused)$/);
    const facts = { requests, submittedMessages, run: fixture.query('SELECT status,reason FROM runs WHERE id=?', fixture.planningRunId),
      attempts: fixture.session.database.prepare('SELECT status,error_kind,diagnostic_ref FROM attempts WHERE task_id=?').all(fixture.planningTaskId),
      sessions: fixture.session.database.prepare('SELECT status,result_ref FROM sessions').all() };
    const resultRef = (facts.sessions[0] as { result_ref?: string } | undefined)?.result_ref;
    const diagnostic = resultRef ? await createArtifactVerifier({ artifacts: fixture.core.artifactStore, files: fixture.core.artifactFileStore,
      limits: { maxReadBytes: 1048576 } }).readVerifiedContent(fixture.projectId, resultRef) : null;
    expect(facts.run, JSON.stringify({ ...facts, diagnostic: diagnostic ? new TextDecoder().decode(diagnostic.content).slice(0, 4000) : null })).toMatchObject({ status: 'succeeded' });
    expect(fixture.query('SELECT status FROM planning_contexts WHERE run_id=?', fixture.planningRunId)).toMatchObject({ status: 'candidate_published' });
    expect(requests).toBe(mode === 'managed' ? 9 : 2);
    const recording = fixture.session.database.prepare(`SELECT diagnostics FROM recording_manifests
      WHERE project_id=? AND finalized=1 ORDER BY version DESC LIMIT 1`).get(fixture.projectId) as { diagnostics: string };
    expect(JSON.parse(recording.diagnostics)).toContain('request_connection_failures:0');
    expect(declaredTools).toContain('planning_candidate_submit');
    expect(declaredTools).toContain('read_project_document');
    const documentArtifact = fixture.session.database.prepare(`SELECT id FROM artifacts
      WHERE project_id=? AND kind='project-document-context' AND status='ready'`).get(fixture.projectId) as { id: string };
    expect(documentArtifact).toBeDefined();
    const documentContent = await createArtifactVerifier({ artifacts: fixture.core.artifactStore, files: fixture.core.artifactFileStore,
      limits: { maxReadBytes: 2097152 } }).readVerifiedContent(fixture.projectId, documentArtifact.id);
    expect(JSON.parse(new TextDecoder().decode(documentContent.content))).toMatchObject({
      schemaVersion: 1, projectId: fixture.projectId, documents: { schemaVersion: 1, featureMapped: mode === 'managed' },
    });
    if (mode === 'managed') {
      await expect.poll(async () => {
        await fixture!.core.workExecution.scan();
        const status = fixture!.query('SELECT status FROM execution_batches WHERE id=(SELECT batch_id FROM runs WHERE id=?)',
          fixture!.planningRunId).status;
        if (status !== 'succeeded') throw new Error(JSON.stringify({ status,
          dispatch: fixture!.core.workExecution.dispatchState(fixture!.projectId, fixture!.planningRunId) }));
        return status;
      }, { timeout: 45000 }).toBe('succeeded');
      const detail = await fixture.core.planningQueryService.getPlanningCandidate(fixture.box.localOwner(), { projectId: fixture.projectId, candidateId: fixture.candidateId });
      expect(detail.candidate.state).toBe('published');
      if (detail.candidate.state === 'published') {
        const body = await createArtifactVerifier({ artifacts: fixture.core.artifactStore, files: fixture.core.artifactFileStore,
          limits: { maxReadBytes: 2097152 } }).readVerifiedContent(fixture.projectId, detail.candidate.artifact.artifactId);
        const saved = JSON.parse(new TextDecoder().decode(body.content));
        expect(saved.plan.feature.sourceRefs).toHaveLength(1);
        const approval = await fixture.core.commandService.submit(fixture.box.localOwner(), { schemaVersion: 5,
          commandId: randomUUID(), issuedAt: new Date(F007_NOW_BASE).toISOString(), operation: 'planning.candidate.decide',
          scope: { kind: 'project', projectId: fixture.projectId }, expectedRevision: detail.context.targetRevision,
          payload: { candidateId: fixture.candidateId, candidateDigest: detail.candidate.candidateDigest, decision: 'approve', reason: 'offline test' } });
        expect(approval.status, JSON.stringify(approval)).toBe('completed');
        expect(JSON.parse(String(fixture.query('SELECT source_refs FROM features WHERE id=?', fixture.featureId).source_refs)))
          .toEqual(saved.plan.feature.sourceRefs);
        const audit = await fixture.core.managedDocuments.locations(fixture.box.localOwner(), fixture.projectId, fixture.featureId, true);
        expect(audit.snapshots?.[0]?.documents[0]).toMatchObject({ path: 'prd/feature.md', changed: true,
          reads: [expect.objectContaining({ runId: fixture.planningRunId })] });
        expect(JSON.stringify(audit)).not.toContain('ORIGINAL_MANAGED_PRD');
        expect(audit.snapshots?.[0]?.documents[1]).toMatchObject({ path: 'design.md', referencedBy: 'prd/feature.md',
          reads: [expect.objectContaining({ runId: fixture.planningRunId })] });
        expect(audit.snapshots?.find(item => item.stage === 'feature')?.documents.map(doc => doc.path))
          .toEqual(['prd/feature.md', 'design.md', 'repository/docs/api.md', 'zz-边界.md']);
        expect(audit.snapshots?.find(item => item.stage === 'feature')?.documents[1].taskIds).toHaveLength(1);
        expect(audit.snapshots?.find(item => item.stage === 'planner')?.documents).toHaveLength(3);
        const drift = audit.snapshots!.find(item => item.stage === 'feature')!.drift!;
        expect(drift.pending).toBe(true);
        expect(drift.changes.map(change => change.path)).toEqual(['prd/feature.md']);
        const docs = fixture.core.managedDocuments;
        const verifier = createArtifactVerifier({ artifacts: fixture.core.artifactStore, files: fixture.core.artifactFileStore,
          limits: { maxReadBytes: 2097152 } });
        const preflight = createExecutionPreflight({ session: fixture.session, profileStore: createSqliteProjectProfileStore(fixture.session),
          inspect: async () => [], documentChanges: docs.changes, readInput: async (id, ref) => (await verifier.readVerifiedContent(id, ref)).content });
        const check = async (runId?: string) => (await preflight(fixture!.projectId, [fixture!.featureId], { runId }))
          .filter(issue => issue.stage === 'documents');
        expect(await check()).toMatchObject([{ reason: 'managed_documents_changed', inputPath: 'prd/feature.md' }]);
        expect(await check('existing')).toEqual([]);
        const args = [fixture.box.localOwner(), fixture.projectId, fixture.featureId] as const;
        await withKnowledgeHost(async host => {
          const { client } = await host.scoped(args[0], { managedDocuments: docs });
          const observed = await client.getProjectDocuments(args[1], args[2], true);
          expect(observed.snapshots?.find(item => item.stage === 'feature')?.drift).toEqual(drift);
          await expect(client.keepFrozenDocuments(args[1], args[2], 'a'.repeat(64))).rejects.toThrow();
          expect(await client.keepFrozenDocuments(args[1], args[2], drift.decisionDigest)).toMatchObject({ keptFrozen: true });
        });
        expect(await check()).toEqual([]);
        expect((await docs.locations(...args, true)).snapshots!.find(item => item.stage === 'feature')!.drift!.pending).toBe(false);
        writeFileSync(join(audit.workingDirectory, 'ui/新交互.md'), '# Additional UI\nFeature: ' + fixture.featureId);
        expect((await docs.locations(...args, true)).snapshots!.find(item => item.stage === 'feature')!.drift!.changes)
          .toContainEqual(expect.objectContaining({ path: 'ui/新交互.md', previous: null }));
        writeFileSync(join(audit.workingDirectory, 'design.md'), '# UPDATED');
        await expect(docs.keepFrozen(...args, drift.decisionDigest)).rejects.toThrow('managed_document_changed');
        expect(await check()).toHaveLength(1);
        const next = (await docs.locations(...args, true)).snapshots!.find(item => item.stage === 'feature')!.drift!;
        await docs.keepFrozen(...args, next.decisionDigest);
        const budget = { batch: { maxRuns: 1, maxTotalAttempts: 3, maxRuntimeStarts: 3, maxNoProgressRuns: 1,
          deadlineUtcMs: F007_NOW_BASE + 3600000 }, run: { maxAttemptsPerRun: 3, runTimeLimitMs: 600000 } };
        const scope = { featureIds: [fixture.featureId], budget };
        const preview = await fixture.core.executionPreview.previewExecution(fixture.projectId, scope);
        expect(preview.status, JSON.stringify(preview)).toBe('ready');
        if (preview.status !== 'ready') throw new Error('preview unavailable');
        coding = true;
        const started = await fixture.core.commandService.submit(args[0], { schemaVersion: 5, commandId: randomUUID(),
          issuedAt: new Date(F007_NOW_BASE).toISOString(), operation: 'execution.start',
          scope: { kind: 'project', projectId: fixture.projectId }, payload: { ...scope, previewDigest: preview.previewDigest } });
        expect(started.status, JSON.stringify(started)).toBe('accepted');
        if (started.status !== 'accepted' || !('runId' in started)) throw new Error('run unavailable');
        const runId = started.runId;
        for (const operation of ['execution.pause', 'execution.resume'] as const) {
          const revision = fixture.query('SELECT revision FROM runs WHERE id=?', runId).revision;
          const receipt = await fixture.core.commandService.submit(args[0], { schemaVersion: 5, commandId: randomUUID(),
            issuedAt: new Date(F007_NOW_BASE).toISOString(), operation, expectedRevision: revision,
            scope: { kind: 'project', projectId: args[1] }, payload: { runId, batchId: null } });
          expect(receipt.status, JSON.stringify(receipt)).toBe('completed');
          if (operation === 'execution.pause') writeFileSync(join(audit.workingDirectory, 'design.md'), '# AFTER_PAUSE');
        }
        if (scenario === 'recovery') {
          await fixture.core.workExecution.scan();
          await expect.poll(() => fixture!.query('SELECT reason FROM runs WHERE id=?', runId).reason,
            { timeout: 40000 }).toBe('design_review_evidence_missing');
          const command = async (recoveryOnly: boolean) => fixture!.core.commandService.submit(args[0], {
            schemaVersion: 5, commandId: randomUUID(), issuedAt: new Date(F007_NOW_BASE).toISOString(),
            operation: 'execution.resume', expectedRevision: fixture!.query('SELECT revision FROM runs WHERE id=?', runId).revision,
            scope: { kind: 'project', projectId: args[1] }, payload: { runId, batchId: null, ...(recoveryOnly ? { recoveryOnly } : {}) } });
          expect(await command(true)).toMatchObject({ status: 'completed', result: { recoveryOnly: true, resumed: false } });
          expect(fixture.query('SELECT COUNT(*) AS n FROM runtime_start_reservations WHERE run_id=?', runId).n).toBe(1);
          expect(fixture.query('SELECT COUNT(*) AS n FROM attempts WHERE run_id=?', runId).n).toBe(1);
          expect(await command(false)).toMatchObject({ status: 'completed' });
        }
        await expect.poll(async () => {
          await fixture!.core.workExecution.scan();
          return fixture!.query("SELECT status FROM tasks WHERE id='t-1'").status;
        }, { timeout: 75000, interval: 500 }).toBe('passed').catch(() => {
          throw new Error(JSON.stringify({ turn, runs: fixture!.session.database.prepare('SELECT status,reason FROM runs').all(),
            attempts: fixture!.session.database.prepare('SELECT status,error_kind FROM attempts').all(),
            operations: fixture!.session.database.prepare('SELECT status,operation_type FROM git_operations').all() }));
        });
        expect(fixture.session.database.prepare("SELECT status,error_kind FROM attempts WHERE task_id='t-1' ORDER BY number").all())
          .toEqual([{ status: 'failed', error_kind: 'code_failure' }, { status: 'succeeded', error_kind: null }]);
        await expect.poll(async () => {
          await fixture!.core.workExecution.scan();
          return fixture!.query('SELECT status FROM features WHERE id=?', args[2]).status;
        }, { timeout: 30000 }).toBe('completed');
        expect(fixture.query('SELECT status FROM runs WHERE id=?', runId).status).toBe('succeeded');
        expect(fixture.query("SELECT status FROM git_operations WHERE operation_type='task_commit'").status).toBe('succeeded');
        const delivery = (await docs.locations(...args, true)).snapshots!.find(item => item.stage === 'feature')!;
        for (const doc of delivery.documents) expect(doc.reads.filter(read => read.runId === runId)).toHaveLength(2);
      }
    }
    if (!coding) {
      expect(declaredTools).not.toContain('execute_command');
      expect(declaredTools).not.toContain('write_file');
      expect(fixture.query("SELECT COUNT(*) AS n FROM runs WHERE purpose='execute'")).toEqual({ n: 0 });
    }
  } finally {
    await fixture?.close();
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    rmSync(root, { recursive: true, force: true });
  }
}, 120000);
