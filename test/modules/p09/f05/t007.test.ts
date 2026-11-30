import { describe, expect, it } from 'vitest';
import * as matrix from '../../../helpers/process-matrix.ts';

describe('process matrix backend selection', () => {
  it('enumerates both trusted backends and rejects unknown selections', () => {
    expect(Reflect.get(matrix, 'processMatrixBackends')).toEqual(['native', 'execa']);
    const select = Reflect.get(matrix, 'processMatrixBackend');
    expect(typeof select).toBe('function');
    expect(select('native')).toBe('native');
    expect(select('execa')).toBe('execa');
    expect(() => select('unknown')).toThrow();
  });
});
