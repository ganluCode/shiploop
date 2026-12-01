/** Explicit Phase-only entry. All primary scenarios use the existing real CLI/Host
 * factory (temporary repo, HOME, dataRoot, Core-owned DB writes, managed cleanup).
 * Runtime is an offline scripted substitute; no paid models or production Host.
 * Supplemental integration reports prove their selected assertions only, not a
 * complete same-identity Phase closure. Importing the local plan runs none of this.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'vitest';
import { ACCEPTANCE_RUN_SCENARIOS, ACCEPTANCE_CHECKS } from '../../helpers/harness-integration/acceptance-plan.ts';
import { runRunScenario } from '../../helpers/p09-2/run-phase-scenarios.ts';
import { runFailureCase } from '../../helpers/harness-integration/failure-phase.ts';

for (const scenario of ACCEPTANCE_RUN_SCENARIOS) {
  it(`P09-13 acceptance Host/CLI: ${scenario}`, async () => {
    await runRunScenario(scenario, mkdtempSync(join(tmpdir(), `shiploop-f13-${scenario}-evidence-`)));
  }, 240_000);
}
for (const scene of ACCEPTANCE_CHECKS) {
  it(`P09-13 supplemental acceptance: ${scene.id}`, async () => {
    await runFailureCase(scene, mkdtempSync(join(tmpdir(), `shiploop-f13-${scene.id}-evidence-`)));
  }, 600_000);
}
