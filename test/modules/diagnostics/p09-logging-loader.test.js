import { expect, it } from 'vitest';
import { resolve } from '../../helpers/node-ts-loader/hooks.mjs';

it('resolves both logging public entries to current source without built artifacts', async () => {
  for (const [specifier, suffix] of [
    ['shiploop-core/logging', '/packages/core/src/adapters/logging/operational-logging.ts'],
    ['shiploop-host/logging', '/packages/host/src/logging.ts'],
  ]) {
    const result = await resolve(specifier, {}, () => { throw new Error('stale_dist_fallback'); });
    expect(result.shortCircuit).toBe(true);
    expect(result.url.endsWith(suffix)).toBe(true);
  }
  const fallback = { url: 'external' };
  expect(await resolve('other-package', {}, async () => fallback)).toBe(fallback);
});
