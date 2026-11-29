import { it } from 'vitest';
import { runClaudePhase } from '../../helpers/harness-claude-f010/phase-fixture.ts';
// Phase required, independently selected; excluded from Task local checks.
it('Claude redaction real temporary resources', () => runClaudePhase('redaction'), 120000);
