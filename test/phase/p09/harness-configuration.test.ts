/** Registered P09-11 freeze scenario, delivered by P09-12; separate from Task-local checks. */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'vitest';
import { runConfigurationFreezeScenario } from '../../helpers/harness-integration/configuration-phase.ts';
it('FREEZE-SESSION-A-TASK-B: active A retains old input; B takes the new policy exactly once',async()=>{
  await runConfigurationFreezeScenario(mkdtempSync(join(tmpdir(),'shiploop-f12-freeze-evidence-')));
},90000);
