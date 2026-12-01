/** Phase-only, no real model or production Host. */
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {it} from 'vitest';
import {selectFailureCases} from '../../helpers/harness-integration/failure-plan.ts';
import {runFailureCase} from '../../helpers/harness-integration/failure-phase.ts';
for(const scene of selectFailureCases('git-notification')){
  it(`P09-12 ${scene.id}`,async()=>runFailureCase(scene,mkdtempSync(join(tmpdir(),'shiploop-f12-failure-evidence-'))),600000);
}

import { runResilienceCase } from '../../helpers/p09-2/resilience-scenarios.ts';
for(const id of ['recovery-git-receipt','restart-notification-receipt','fault-recorder-required','fault-serialization'] as const){
  it(`P09-12 real Host fault window: ${id}`,async()=>runResilienceCase(id,mkdtempSync(join(tmpdir(),'shiploop-f12-host-fault-evidence-'))),390000);
}
