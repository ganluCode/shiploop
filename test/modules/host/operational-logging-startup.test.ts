import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock('../../../packages/host/src/locking/index.ts', () => ({ openLockedWriter: async () => {
  const logger = { child() { return this; }, log(_level: string, event: string) { state.calls.push(event); } };
  return { writer: { logger, dataRestoreIsolation: false,
    workExecution: { enterRecovery() {}, async close() { state.calls.push('work.close'); } },
    baselineExecutionService: { async recover() { throw new Error('recovery_failed'); } },
    executionDebug: { async close() { state.calls.push('debug.close'); } },
    async closeDiagnostics() { state.calls.push('logger.close'); return true; },
  }, async close() { state.calls.push('writer.close'); } };
} }));
import { startHost } from '../../../packages/host/src/runtime/host-startup.ts';

it('rejects an invalid log level before opening the writer', async () => {
  state.calls.length = 0;
  await expect(startHost({ dataRoot: '/not-used', platform: 'darwin', env: {}, logLevel: 'verbose' as never,
    capabilityCatalog: { resolve: () => undefined } as never })).rejects.toMatchObject({ code: 'invalid_input' });
  expect(state.calls).toEqual([]);
});

it('closes diagnostics after work, debug, and writer on failed startup', async () => {
  state.calls.length = 0;
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'host-logging-failure-')));
  try {
    await expect(startHost({ dataRoot: root, platform: 'darwin', env: {}, capabilityCatalog: { resolve: () => undefined } as never })).rejects.toThrow('recovery_failed');
    expect(state.calls).toEqual(['host.starting', 'host.start_failed', 'work.close', 'debug.close', 'writer.close', 'logger.close']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
