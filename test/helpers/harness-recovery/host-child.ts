/** A real, disposable loopback Host. No production discovery, credentials or dataRoot. */
import { startHost } from '../../../packages/host/src/index.ts';
import { createCommandProcessAdapter } from '../../../packages/core/src/adapters/process/command-process.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../packages/core/src/ports/runtime-capabilities.ts';
const [dataRoot] = process.argv.slice(2);
const capabilityCatalog = createStaticRuntimeCapabilityCatalog([{runtimeId: 'fake', providers: [{providerId: 'test-provider', models: ['fake-model']}]}]);
const host = await startHost({ dataRoot, capabilityCatalog, env: {} });
process.send?.({ kind: 'host-ready' });
process.once('message', async (raw: unknown) => {
  if (!raw || typeof raw !== 'object' || !('argv' in raw) || !('cwd' in raw)) throw new Error('invalid_launch');
  const { argv, cwd } = raw;
  if (!Array.isArray(argv) || !argv.every(v => typeof v === 'string') || typeof cwd !== 'string') throw new Error('invalid_launch');
  const handle = await createCommandProcessAdapter({ stopGraceMs: 100, stopConfirmMs: 2000 }).start({
    argv, cwd, environment: {}, timeoutMs: 60_000, maxInputBytes: 65536, maxOutputBytes: 65536,
  }, async identity => {
    process.send?.({ kind: 'identity', identity });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('identity_ack_timeout')), 5000);
      process.once('message', ack => {
        clearTimeout(timer);
        if (ack && typeof ack === 'object' && 'launchId' in ack && ack.launchId === identity.launchId) resolve();
        else reject(new Error('identity_ack_invalid'));
      });
    });
    return { launchId: identity.launchId };
  });
  for await (const _chunk of handle.output) { /* bounded drain */ }
  await handle.result; await host.close();
});
