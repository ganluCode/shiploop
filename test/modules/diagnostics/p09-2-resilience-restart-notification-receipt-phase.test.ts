/** Required Phase scene; deliberately absent from the Task-local index. */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'vitest';
import { runResilienceCase } from '../../helpers/p09-2/resilience-scenarios.ts';

it('[case:restart-notification-receipt] real Host/SQLite/Git: restart-notification-receipt', async () => {
  const directory = mkdtempSync(join(process.env.P09_EVIDENCE_DIR ?? tmpdir(), 'p09-2-restart-notification-receipt-'));
  await runResilienceCase('restart-notification-receipt', directory);
}, 390_000);
