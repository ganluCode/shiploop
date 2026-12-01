/** Required Phase integration: actual Host/Git/SQLite/process/OTLP. Not a Task-local check. */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'vitest';
import { runTraceScenario } from '../../helpers/p09-3/run-trace-scenarios.ts';

it('[case:no-change] exports real Trace and verifies independent facts', async () => {
  const directory = mkdtempSync(join(process.env.P09_EVIDENCE_DIR ?? tmpdir(), 'p09-3-no-change-'));
  await runTraceScenario('no-change', directory);
}, 290_000);
