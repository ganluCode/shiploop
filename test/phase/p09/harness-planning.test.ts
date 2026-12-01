import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'vitest';
import { runPlannerScenario } from '../../helpers/harness-integration/planning-phase.ts';
for (const runtime of ['pi','codex_cli','claude_code'] as const) {
  it(`P09-12 offline planner approval: ${runtime}`,async()=>runPlannerScenario(runtime,mkdtempSync(join(tmpdir(),'shiploop-f12-planner-evidence-'))),90000);
}
