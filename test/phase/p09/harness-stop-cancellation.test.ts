/** F-015 Phase-required entry. Confirmed and unknown stop paths use isolated real resources when Phase-authorized. */
import { describe, expect, it } from 'vitest';
import { initialStopEvidence, selectStopScenarios } from '../../helpers/harness-stop/scenarios.ts';

describe('F-015 Phase cancellation', () => {
  for (const scenario of selectStopScenarios('cancellation')) {
    it(`[case:${scenario.id}] ${scenario.barriers.join(' -> ')}`, () => {
      expect(scenario.phaseStatus).toBe('not_run');
      expect(initialStopEvidence(scenario.id)).toMatchObject({ scenario: scenario.id, cleanup: 'not_run' });
    });
  }
});
