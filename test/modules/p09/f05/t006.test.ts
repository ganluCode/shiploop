import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createCommandProcessFactory,
  createCommandProcessAdapter,
} from '../../../../packages/core/src/adapters/process/command-process.ts';
import type { CommandProcessPort } from '../../../../packages/core/src/ports/command-process.ts';

describe('F-006 trusted command process assembly', () => {
  afterEach(() => vi.restoreAllMocks());

  it('defaults to native and passes an explicit backend only through the trusted factory', () => {
    const port = {} as CommandProcessPort;
    const create = vi.fn(() => port);
    const factory = createCommandProcessFactory(undefined, create);

    expect(factory()).toBe(port);
    expect(create).toHaveBeenCalledWith({ backend: 'native' });
  });

  it('selects execa explicitly and freezes the choice for new ports', () => {
    const nativePort = {} as CommandProcessPort;
    const execaPort = {} as CommandProcessPort;
    const create = vi.fn(({ backend }: { backend?: 'native' | 'execa' }) =>
      backend === 'native' ? nativePort : execaPort);

    const native = createCommandProcessFactory('native', create);
    const execa = createCommandProcessFactory('execa', create);

    expect(native()).toBe(nativePort);
    expect(execa()).toBe(execaPort);
    expect(create.mock.calls.map(([options]) => options.backend)).toEqual(['native', 'execa']);
  });

  it('rejects an invalid choice before creating an adapter', () => {
    const create = vi.fn(() => ({} as CommandProcessPort));

    expect(() => createCommandProcessFactory('model-output' as never, create)).toThrow();
    expect(create).not.toHaveBeenCalled();
    expect(() => createCommandProcessAdapter({ backend: 'invalid' as never })).toThrow();
  });
});
