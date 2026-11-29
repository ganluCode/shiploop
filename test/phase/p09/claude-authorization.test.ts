import { it } from 'vitest';
import { runClaudePhase } from '../../helpers/harness-claude-f010/phase-fixture.ts';
// Phase required, independently selected; excluded from Task local checks.
it('Claude authorization real temporary resources', () => runClaudePhase('authorization'), 120000);
