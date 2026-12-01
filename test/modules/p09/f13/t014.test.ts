import { describe, expect, it } from 'vitest';
import * as live from '../../../../scripts/acceptance/p09-live.ts';

describe('P09 F-014 full Feature live entry prerequisites', () => {
  it('exposes a Feature execution entry in addition to the smoke matrix', () => {
    expect(live).toHaveProperty('runP09LiveFeature', expect.any(Function));
  });

  it('does not infer live coverage from an unexecuted selection', () => {
    const cells = live.createP09LivePlan({ nodeMajor: 22, runtime: 'codex' });
    expect(cells).toHaveLength(6);
    expect(cells.every(cell => cell.status === 'not_run')).toBe(true);
    expect(cells.filter(cell => cell.reason === 'authorization_required')).toHaveLength(1);
  });
});
