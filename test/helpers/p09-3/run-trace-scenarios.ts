/** Explicit Phase runner only. Importing this module starts no resources. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRunScenario } from '../p09-2/run-phase-scenarios.ts';
import { git } from '../git-repo.ts';
import { openTraceCollector } from './trace-collector.ts';
import { assessTraceEvidence, assertTraceAgainstFacts, validateTracePlan, type TraceEvidence, type TraceIdentity } from './trace-evidence.ts';

export async function runTraceScenario(scenario: TraceIdentity['scenario'], directory: string) {
  const plan = validateTracePlan(scenario);
  const source = fileURLToPath(new URL('../../../', import.meta.url));
  const commit = git(['rev-parse', 'HEAD'], source).trim();
  assert.equal(git(['status', '--porcelain'], source).trim(), '', 'Phase requires a clean tested commit');
  const cases = plan.debugModes.map(debug => {
    const identity: TraceIdentity = { commit, platform: process.platform, node: process.version, scenario, debug };
    const root = join(directory, debug ? 'debug-on' : 'debug-off'); mkdirSync(root, { recursive: true });
    return { root, identity, evidence: { ...identity, outcome: 'not_run' } as TraceEvidence };
  });
  const saveResult = () => {
    for (const c of cases) writeFileSync(join(c.root, 'trace-result.json'), JSON.stringify(c.evidence, null, 2) + '\n');
    writeFileSync(join(directory, 'trace-matrix-result.json'), JSON.stringify({ commit, scenario,
      cases: cases.map(c => c.evidence), phaseAccepted: false, paidModelCalls: 0, notificationChannel: 'local-results' }, null, 2) + '\n');
  };
  saveResult();
  const collector = await openTraceCollector();
  let completed = false;
  try {
    await runRunScenario(scenario, directory, {
      traceCollectorUrl: collector.url,
      onStarting(debug) { const c = cases.find(c => c.identity.debug === debug)!; c.evidence.outcome = 'fail'; saveResult(); },
      onCollected(facts, debug, root, files, inspected) {
        const c = cases.find(c => c.identity.debug === debug)!;
        const capture = collector.drain();
        const save = (observation: string, value: unknown) => {
          const path = `trace-${observation}.json`;
          const bytes = JSON.stringify({ schemaVersion: 1, ...c.identity, runId: facts.runId, value }, null, 2) + '\n';
          writeFileSync(join(root, path), bytes);
          return { observation, path, sha256: createHash('sha256').update(bytes).digest('hex') };
        };
        c.evidence.artifacts = [save('otlp', capture), save('diagnostics', { files, inspected })];
        assert.equal(capture.failed, false, 'collector_capture_failed');
        assertTraceAgainstFacts(facts, capture.requests, files);
      },
    });
    completed = true;
  } finally {
    try {
      const closed = await collector.close();
      for (const c of cases) {
        Object.assign(c.evidence, closed);
        if (completed && c.evidence.artifacts) {
          c.evidence.outcome = 'passed';
          if (assessTraceEvidence(c.evidence, c.identity, c.root) !== 'complete') c.evidence.outcome = 'fail';
        }
      }
    } finally { saveResult(); }
  }
  assert.ok(cases.every(c => c.evidence.outcome === 'passed'), 'trace_stored_evidence_incomplete');
}
