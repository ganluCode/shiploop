/** Phase integration asset. Run explicitly; excluded from the F-007 Task-local index. */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'vitest';
import { runLoggingPhaseGroup } from '../../helpers/p09-1/logging-phase-scenarios.ts';

it('[case:restart-persistence] real Host/CLI logging: restart-persistence', async () => {
  // Evidence survives resources and failures; every run uses a fresh directory.
  const directory = mkdtempSync(join(process.env.P09_EVIDENCE_DIR ?? tmpdir(), 'p09-restart-persistence-'));
  await runLoggingPhaseGroup('restart-persistence', directory);
}, 190000);
