import { it } from 'vitest';
import { selectClaudeFaultGroup } from '../../helpers/harness-claude-f011/scenarios.ts';
import { runClaudeFaultPhase } from '../../helpers/harness-claude-f011/phase-fixture.ts';
// Explicit Phase selection only. Never part of t011's local scoped check.
for (const scenario of selectClaudeFaultGroup('hooks-security')) {
  it(scenario.id, () => runClaudeFaultPhase(scenario), scenario.budgetMs);
}
