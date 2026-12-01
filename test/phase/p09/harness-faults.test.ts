/** Phase-required integration entry. Task t011 must never execute this file. */
import { describe, it } from 'vitest';
import { FAULT_SCENARIOS } from '../../helpers/harness-faults/scenarios.ts';
import { runFaultScenario } from '../../helpers/harness-faults/phase-fixture.ts';

for (const group of ['delivery', 'fencing', 'unknown-stop'] as const) {
  describe(`P09-7 Phase harness faults / ${group}`, () => {
    for (const scenario of FAULT_SCENARIOS.filter(s => s.group === group)) {
      it(`[case:${scenario.id}] ${scenario.success.join(', ')}`, async () => {
        await runFaultScenario(scenario);
      }, 60_000);
    }
  });
}
