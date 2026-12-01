/** Phase-only: fresh Host, SQLite, Git and real check processes. */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'vitest';
import { runRunScenario } from '../../helpers/p09-2/run-phase-scenarios.ts';

for (const scenario of ['verification-failed', 'manual-gate'] as const) {
  it(`P09-12 verification gate: ${scenario}`, async () => {
    await runRunScenario(scenario, mkdtempSync(join(tmpdir(), `shiploop-f12-${scenario}-evidence-`)));
  }, 240_000);
}

// Supplemental assertions reuse existing real verification/repair code, not a copied state machine.
import { selectFailureCases } from '../../helpers/harness-integration/failure-plan.ts';
import { runFailureCase } from '../../helpers/harness-integration/failure-phase.ts';
for(const scene of selectFailureCases('verification-gates')){
  it(`P09-12 ${scene.id}`,async()=>runFailureCase(scene,mkdtempSync(join(tmpdir(),'shiploop-f12-gates-evidence-'))),600000);
}
