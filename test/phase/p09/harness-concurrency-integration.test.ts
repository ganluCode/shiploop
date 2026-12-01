/** Independently selected Phase windows; never collected by Task-local check target. */
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {it} from 'vitest';
import {CONCURRENCY_CHECKS} from '../../helpers/harness-integration/concurrency-plan.ts';
import {DAG_REGRESSION_CHECKS} from '../../helpers/harness-integration/dag-concurrency.ts';
import {runFailureCase} from '../../helpers/harness-integration/failure-phase.ts';
import {runPlannerScenario} from '../../helpers/harness-integration/planning-phase.ts';
for(const runtime of ['codex_cli','claude_code','pi'] as const){
  it(`F013 mixed route registration: ${runtime}`,async()=>runPlannerScenario(runtime,mkdtempSync(join(tmpdir(),'shiploop-f013-route-evidence-'))),90000);
}
for(const scene of [...CONCURRENCY_CHECKS, ...DAG_REGRESSION_CHECKS]){
  it(`F013 ${scene.caseId}: ${scene.id}`,async()=>runFailureCase(scene,mkdtempSync(join(tmpdir(),'shiploop-f013-window-evidence-'))),600000);
}
// Each inherited window has its own Run and resources. Their reports are coverage reuse,
// not one mixed-runtime ABC execution; full Phase acceptance still needs the bound identity/facts.
