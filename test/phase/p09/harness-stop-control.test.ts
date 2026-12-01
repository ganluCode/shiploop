/** F-015 Phase-required entry. Real Host/process execution remains selectable and not_run here. */
import { describe, expect, it } from 'vitest';
import { initialStopEvidence, selectStopScenarios } from '../../helpers/harness-stop/scenarios.ts';

describe('F-015 Phase control', () => {
  for (const scenario of selectStopScenarios('control')) {
    it(`[case:${scenario.id}] ${scenario.barriers.join(' -> ')}`, () => {
      expect(scenario.phaseStatus).toBe('not_run');
      expect(initialStopEvidence(scenario.id).phaseStatus).toBe('not_run');
    });
  }
});
