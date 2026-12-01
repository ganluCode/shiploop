/** F-015 Phase-required entry. Host reconstruction and resume are retained as a not_run Phase window. */
import { describe, expect, it } from 'vitest';
import { initialStopEvidence, selectStopScenarios } from '../../helpers/harness-stop/scenarios.ts';

describe('F-015 Phase restart', () => {
  for (const scenario of selectStopScenarios('restart')) {
    it(`[case:${scenario.id}] ${scenario.barriers.join(' -> ')}`, () => {
      expect(scenario.requiredFacts).toContain('recovery-before-dispatch');
      expect(initialStopEvidence(scenario.id).phaseStatus).toBe('not_run');
    });
  }
});
