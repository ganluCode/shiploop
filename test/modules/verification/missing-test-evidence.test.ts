import { expect, it } from 'vitest';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { openBindingFixture, BINDING_NOW } from '../../helpers/p03-6/input-binding-fixture.ts';
import { createNodeTaskVerificationExecutor } from '../../../packages/core/src/application/node-task-verification.ts';
import { createSqliteVerificationStore } from '../../../packages/core/src/adapters/sqlite/verification-store.ts';
import { createSqliteAtomicCommandStore } from '../../../packages/core/src/adapters/sqlite/atomic-commands.ts';
import { createArtifactFileStore } from '../../../packages/core/src/adapters/fs/artifact-files.ts';
import { createCommandProcessAdapter } from '../../../packages/core/src/adapters/process/command-process.ts';

const runner = fileURLToPath(new URL('../../../packages/core/src/adapters/process/scoped-check.ts', import.meta.url));
const target = 'test/modules/p09/f11/t010.test.ts';
it.each(['current', 'structured', 'legacy', 'unbound', 'existing', 'symlink', 'traversal', 'extra-output', 'unknown-stop'])(
  'requires independent, frozen-target, stopped missing-test evidence: %s', async mode => {
    const f = await openBindingFixture();
    try {
      const claim = f.claimTask('t-1'), root = f.box.repoDirA;
      const missing = mode === 'traversal' ? 'test/../outside.test.ts' : target;
      if (mode === 'existing') { mkdirSync(dirname(join(root, target)), { recursive: true }); writeFileSync(join(root, target), 'preserve'); }
      if (mode === 'symlink') { mkdirSync(join(root, 'test'), { recursive: true }); symlinkSync(f.box.repoDirB, join(root, 'test/modules')); }
      const prefix = mode === 'legacy' ? 'Required test target missing: ' : 'Missing confirmed test target: ';
      const argv = mode === 'structured' ? [process.execPath, '-e', `console.log('SHIPLOOP_NODE_CHECK_DIAGNOSTIC='+JSON.stringify({schemaVersion:1,protocol:'shiploop.node-check-diagnostic',checkKey:'missing',code:'required_test_missing',target:${JSON.stringify(target)}}));process.stderr.write('任意本地化说明');process.exitCode=1;`, target]
        : mode === 'current' ? [process.execPath, runner, 'missing', target]
        : [process.execPath, '-e', `process.stderr.write(${JSON.stringify(prefix)}+${JSON.stringify(missing)}+'\\n'${mode === 'extra-output' ? "+'unrelated error\\n'" : ''});process.exitCode=1;`,
          ...(mode === 'unbound' ? [] : [missing])];
      const processes = createCommandProcessAdapter({ stopGraceMs: 500, stopConfirmMs: 1000 });
      const executor = createNodeTaskVerificationExecutor({
        processes: mode !== 'unknown-stop' ? processes : { ...processes, async start(...args) {
          const handle = await processes.start(...args);
          return { ...handle, result: handle.result.then(result => ({ ...result, stop: { confirmed: false as const } })),
            stopped: Promise.resolve({ confirmed: false as const }) };
        } },
        verification: createSqliteVerificationStore(f.session, { nowUtcMs: () => BINDING_NOW }),
        atomic: createSqliteAtomicCommandStore(f.session), artifacts: f.artifacts,
        files: createArtifactFileStore({ dataRoot: f.box.dataRoot }), resolveCwd: async () => root,
        resolveEnvironment: () => ({}), confirmProcessIdentity: async () => {},
      });
      const result = await executor.start({ projectId: f.projectId, featureId: f.featureId, runId: f.runId,
        taskId: 't-1', attemptId: claim.receipt.attempt.id, executionVersion: claim.receipt.attempt.executionVersion,
        batchId: randomUUID(), operation: 'test.missing', evidenceOperationId: randomUUID(), codeDigest: 'a'.repeat(64), policyDigest: 'b'.repeat(64),
        environmentSummary: {},
        plan: { status: 'ready', selectedChecks: [{ checkKey: 'missing', scope: 'task', kind: 'command', argv,
          cwdRef: null, environmentRef: null, timeout: 5000, required: true, requirementRefs: [] }] }, targets: ['missing'],
      });
      if (['current','structured','legacy'].includes(mode)) {
        expect(result.results[0]).toMatchObject({ status: 'failed', reason: 'required_test_missing', testCount: null });
      } else {
        expect(result.results[0].evidence).not.toBeNull();
        expect(result.results[0].reason).toBe(mode === 'unknown-stop' ? 'stop_unconfirmed' : 'invalid_result_protocol');
        expect(result.results[0].status).not.toBe('passed');
        expect(result.results[0].reason).not.toBe('required_test_missing');
      }
    } finally { f.close(); }
  }, 30000);
