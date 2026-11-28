/** Required Phase scene: independent Tasks remain serial within one Run; successor waits for both DAG prerequisites. */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'vitest';
import { runResilienceCase } from '../../helpers/p09-2/resilience-scenarios.ts';

it('[case:concurrency-independent-tasks] real Host/SQLite/Git: same Run serial Tasks and DAG waiting', async () => {
  const directory = mkdtempSync(join(process.env.P09_EVIDENCE_DIR ?? tmpdir(), 'p09-2-concurrency-independent-tasks-'));
  await runResilienceCase('concurrency-independent-tasks', directory);
}, 390_000);
