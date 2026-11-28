/** Required Phase scene; deliberately absent from the Task-local index. */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'vitest';
import { runResilienceCase } from '../../helpers/p09-2/resilience-scenarios.ts';

it('[case:recovery-notification-missing] real Host/SQLite/Git: recovery-notification-missing', async () => {
  const directory = mkdtempSync(join(process.env.P09_EVIDENCE_DIR ?? tmpdir(), 'p09-2-recovery-notification-missing-'));
  await runResilienceCase('recovery-notification-missing', directory);
}, 390_000);
