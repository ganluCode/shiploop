/** Required Phase integration: actual Host/Git/SQLite/process/OTLP. Not a Task-local check. */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'vitest';
import { runTraceScenario } from '../../helpers/p09-3/run-trace-scenarios.ts';

it('[case:manual-gate] exports real Trace and verifies independent facts', async () => {
  const directory = mkdtempSync(join(process.env.P09_EVIDENCE_DIR ?? tmpdir(), 'p09-3-manual-gate-'));
  await runTraceScenario('manual-gate', directory);
}, 290_000);
