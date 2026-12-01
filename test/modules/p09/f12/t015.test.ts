import { describe, expect, it } from 'vitest';
import { assertUniquePhaseEntries, STOP_PHASE_ENTRIES, STOP_SCENARIOS, initialStopEvidence, validateStopEvidence } from '../../../helpers/harness-stop/scenarios.ts';

describe('F-015 Phase scenario delivery', () => {
  it('provides selectable control, cancellation, restart and fencing scenario entries', () => {
    assertUniquePhaseEntries(STOP_PHASE_ENTRIES);
    expect(STOP_PHASE_ENTRIES).toEqual(expect.arrayContaining([
      'test/phase/p09/harness-stop-control.test.ts',
      'test/phase/p09/harness-stop-cancellation.test.ts',
      'test/phase/p09/harness-stop-restart.test.ts',
      'test/phase/p09/harness-stop-fencing.test.ts',
    ]));
    expect(STOP_SCENARIOS.map(scenario => scenario.group)).toEqual([
      'control', 'cancellation', 'cancellation', 'restart', 'fencing',
    ]);
  });

  it('keeps real resource execution and cleanup explicitly not_run until Phase selection', () => {
    for (const scenario of STOP_SCENARIOS) {
      const evidence = initialStopEvidence(scenario.id);
      validateStopEvidence(evidence, () => new Uint8Array(), () => '');
      expect(evidence).toMatchObject({ scenario: scenario.id, phaseStatus: 'not_run', cleanup: 'not_run' });
      expect(scenario.components).toEqual(expect.arrayContaining(['Host', 'SQLite', 'Git', 'supervised script process']));
    }
  });
});
