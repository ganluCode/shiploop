/** Phase-only: true Host child, Git/bare remote, SQLite and check processes. */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'vitest';
import { runRunScenario } from '../../helpers/p09-2/run-phase-scenarios.ts';
for (const id of ['push-enabled', 'no-change'] as const) {
  it(`P09-12 normal chain: ${id}`, async () => {
    await runRunScenario(id, mkdtempSync(join(tmpdir(), `shiploop-f12-${id}-evidence-`)));
  }, 240000);
}
