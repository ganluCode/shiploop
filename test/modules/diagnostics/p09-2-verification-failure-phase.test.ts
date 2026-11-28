/** Phase-only: real temporary project, Host and a scripted Runtime; no paid model. */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { connectToHost } from '../../../packages/host/src/index.ts';
import { runAppCli } from '../../../packages/cli/src/app-execute.ts';
import { healthyChannel, openNotificationVerticalFixture } from '../../helpers/p07-4/notification-vertical-fixture.ts';
import { git } from '../../helpers/git-repo.ts';
import { sentinels } from '../../helpers/p09-1/scenario-config.ts';

it('[case:verification-failure] a failed check leaves its dependent Task unclaimed', async () => {
  const commit = git(['rev-parse', 'HEAD'], process.cwd()).trim();
  expect(git(['status', '--porcelain'], process.cwd())).toBe('');
  const evidenceDir = mkdtempSync(join(process.env.P09_EVIDENCE_DIR ?? tmpdir(), 'p09-2-verification-failure-'));
  const f = await openNotificationVerticalFixture({ prefix: 'p09-2-f010-fail-', secondTaskChain: true });
  let host: Awaited<ReturnType<typeof f.startHost>> | undefined;
  let client: Awaited<ReturnType<typeof connectToHost>> | undefined;
  let outcome = 'fail';
  try {
    host = await f.startHost({ channels: [healthyChannel()] });
    await f.driveFailure(host);
    client = await connectToHost({ canonicalRoot: f.dataRoot });
    let page = await client.debugLogs({ runId: f.runId, limit: 100 });
    const deadline = Date.now() + 30_000;
    while (!page.observation?.nodes.some(node => node.node === 'verification.finished' && node.status === 'failed') && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100));
      page = await client.debugLogs({ runId: f.runId, limit: 100 });
    }
    const before = { business: f.businessFacts() };
    const observation = page.observation;
    expect(observation?.observationTruncated).toBe(false);
    expect(observation?.runId).toBe(f.runId);
    expect(observation?.nodes.some(node => node.node === 'verification.finished' && node.status === 'failed' && node.taskId === 't-1')).toBe(true);
    expect(f.q('SELECT COUNT(*) AS n FROM attempts WHERE run_id = ? AND task_id = ?', f.runId, 't-2')).toEqual({ n: 0 });
    expect(f.q("SELECT COUNT(*) AS n FROM git_operations WHERE run_id = ? AND status = 'succeeded'", f.runId)).toEqual({ n: 0 });
    expect(observation?.nodes.some(node => node.status === 'succeeded' && ['git.commit.completed', 'git.push.completed', 'feature.closeout.completed'].includes(node.node))).toBe(false);
    let stdout = '', stderr = '';
    const result = await runAppCli({ args: ['debug', 'logs', '--run', f.runId, '--data-root', f.dataRoot, '--json'], env: {},
      io: { stdout: value => { stdout += value; }, stderr: value => { stderr += value; } } });
    expect(result.exitCode, stderr).toBe(0);
    const cli = JSON.parse(stdout);
    expect(cli.result.observation.runId).toBe(f.runId);
    for (const sentinel of Object.values(sentinels)) expect(stdout + JSON.stringify(page)).not.toContain(sentinel);
    expect(f.businessFacts()).toEqual(before.business);
    writeFileSync(join(evidenceDir, 'host.json'), JSON.stringify({ commit, scenario: 'verification-failed', runId: f.runId, observation }));
    writeFileSync(join(evidenceDir, 'cli.json'), JSON.stringify({ commit, scenario: 'verification-failed', runId: f.runId, observation: cli.result.observation }));
    writeFileSync(join(evidenceDir, 'business.json'), JSON.stringify({ commit, scenario: 'verification-failed', runId: f.runId, before }));
    outcome = 'passed';
  } finally {
    try { await client?.close(); } finally {
      try { if (host) await f.closeHost(host); } finally { await f.cleanup(); }
    }
    writeFileSync(join(evidenceDir, 'result.json'), JSON.stringify({ commit, scenario: 'verification-failed', outcome, phaseAccepted: false }));
  }
}, 290_000);
