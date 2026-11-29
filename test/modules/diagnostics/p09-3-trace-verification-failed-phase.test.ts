/** Required Phase integration: actual Host/Git/SQLite/process/OTLP. Not a Task-local check. */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'vitest';
import { runTraceScenario } from '../../helpers/p09-3/run-trace-scenarios.ts';

it('[case:verification-failed] exports real Trace and verifies independent facts', async () => {
  const directory = mkdtempSync(join(process.env.P09_EVIDENCE_DIR ?? tmpdir(), 'p09-3-verification-failed-'));
  await runTraceScenario('verification-failed', directory);
}, 290_000);
