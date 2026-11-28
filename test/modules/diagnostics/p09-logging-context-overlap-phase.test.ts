/** Phase integration asset. Run explicitly; excluded from the F-007 Task-local index. */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'vitest';
import { runLoggingPhaseGroup } from '../../helpers/p09-1/logging-phase-scenarios.ts';

it('[case:context-overlap] real Host/CLI logging: context-overlap', async () => {
  // Evidence survives resources and failures; every run uses a fresh directory.
  const directory = mkdtempSync(join(process.env.P09_EVIDENCE_DIR ?? tmpdir(), 'p09-context-overlap-'));
  await runLoggingPhaseGroup('context-overlap', directory);
}, 190000);
