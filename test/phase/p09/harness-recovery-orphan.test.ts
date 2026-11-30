import { describe, it } from 'vitest';
import { selectRecoveryGroup } from '../../helpers/harness-recovery/scenarios.ts';
import { runRecoveryScenario } from '../../helpers/harness-recovery/phase-fixture.ts';

// Phase required: never selected by Task checks. Unsupported platforms fail explicitly.
describe('P09-8 F010 orphan', () => {
  for (const scenario of selectRecoveryGroup('orphan')) {
    it('[case:' + scenario.id + '] ' + scenario.triggers.join(' -> '), () => runRecoveryScenario(scenario), 120000);
  }
});
