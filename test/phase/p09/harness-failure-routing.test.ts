/** Phase-only, no real model or production Host. */
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {it} from 'vitest';
import {selectFailureCases} from '../../helpers/harness-integration/failure-plan.ts';
import {runFailureCase} from '../../helpers/harness-integration/failure-phase.ts';
for(const scene of selectFailureCases('failure-routing')){
  it(`P09-12 ${scene.id}`,async()=>runFailureCase(scene,mkdtempSync(join(tmpdir(),'shiploop-f12-failure-evidence-'))),600000);
}
