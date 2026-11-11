import { describe, expect, it } from 'vitest';
import { resolveWorkSessionLimit } from '../../../packages/core/src/adapters/work-execution.ts';

describe('Work execution session limit', () => {
  it('does not cap the configured session timeout by the renewable dispatch lease', () => {
    expect(resolveWorkSessionLimit(7_200_000)).toBe(7_200_000);
    expect(resolveWorkSessionLimit(undefined)).toBe(60_000);
  });
});
