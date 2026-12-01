/** F-015 Phase-required entry. Late-owner fencing is a real SQLite/process Phase window. */
import { describe, expect, it } from 'vitest';
import { initialStopEvidence, selectStopScenarios } from '../../helpers/harness-stop/scenarios.ts';

describe('F-015 Phase fencing', () => {
  for (const scenario of selectStopScenarios('fencing')) {
    it(`[case:${scenario.id}] ${scenario.barriers.join(' -> ')}`, () => {
      expect(scenario.requiredFacts).toEqual(expect.arrayContaining(['stale-result-rejected', 'new-lease-retained']));
      expect(initialStopEvidence(scenario.id).phaseStatus).toBe('not_run');
    });
  }
});
