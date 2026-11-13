import { expect, it } from 'vitest';
import { connectToHost, startHost } from '../../../packages/host/src/index.ts';
import { createCommandsTestFixture } from '../../helpers/p02-2/index.ts';

it('reads an authorized project snapshot larger than a command body', async () => {
  const fixture = createCommandsTestFixture({ prefix: 'shiploop-large-snapshot-' });
  const host = await startHost({ dataRoot: fixture.dataRoot, capabilityCatalog: fixture.capabilityCatalog, env: {} });
  const client = await connectToHost({ canonicalRoot: fixture.dataRoot });
  try {
    const registered = await client.submitCommand({ operation: 'project.register', scope: { kind: 'registration' },
      payload: { repositoryPath: fixture.repoDirA, displayName: 'Large snapshot', labels: [] } });
    expect(registered.status).toBe('completed');
    if (registered.status !== 'completed') throw new Error('Project registration did not complete');
    const projectId = (registered.result as { project: { id: string } }).project.id;
    const checkDefinitions = Array.from({ length: 20 }, (_, i) => ({ checkKey: `check-${i}`, scope: 'task',
      kind: 'command', argv: ['/usr/bin/true', ...Array.from({ length: 10 }, () => 'a'.repeat(190))], cwdRef: null, environmentRef: null,
      timeout: 1000, required: true, requirementRefs: [] }));
    const created = await client.submitCommand({ operation: 'settings.project.create', scope: { kind: 'project', projectId },
      payload: { schemaVersion: 2, policies: { verification: { requireChecksBeforeDone: true, checkDefinitions,
        fullFallback: { checkRefs: ['check-0'] } } } } });
    expect(created.status).toBe('completed');
    const snapshot = await client.getSnapshot({ kind: 'project', projectId });
    expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeGreaterThan(65536);
    expect(snapshot.project.id).toBe(projectId);
    expect(snapshot.watermark.sequence).toBeGreaterThan(0);
  } finally {
    await client.close();
    await host.close();
    fixture.cleanup();
  }
}, 20_000);
