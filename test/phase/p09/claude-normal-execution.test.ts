import { it } from 'vitest';
import { runClaudePhase } from '../../helpers/harness-claude-f010/phase-fixture.ts';
// Phase required, independently selected; excluded from Task local checks.
it('Claude normal-execution real temporary resources', () => runClaudePhase('normal-execution'), 120000);
