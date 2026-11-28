/** Required Phase integration asset; excluded from the Task-local index. */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'vitest';
import { runRunScenario } from '../../helpers/p09-2/run-phase-scenarios.ts';

it('[case:preflight-rejected] real Git/SQLite/Host/CLI run: preflight-rejected', async () => {
  const directory = mkdtempSync(join(process.env.P09_EVIDENCE_DIR ?? tmpdir(), 'p09-2-preflight-rejected-'));
  await runRunScenario('preflight-rejected', directory);
}, 290_000);
