import { afterEach, expect, it, vi } from 'vitest';
const capture = vi.hoisted(() => ({ records: [] as string[], closed: 0 }));
vi.mock('shiploop-host/logging', () => ({ createOperationalLogging: () => ({
  logger: { child() { return this; }, log(_level: string, event: string) { capture.records.push(event); } },
  async close() { capture.closed++; return true; },
}) }));
vi.mock('../../../packages/cli/src/app/index.ts', () => ({ APP_CLI_COMMANDS: ['config'] }));
vi.mock('../../../packages/cli/src/app-execute.ts', () => ({ runAppCli: async ({ io }: { io: { stdout(s: string): void } }) => {
  io.stdout('{"receipt":"ok"}\n'); return { exitCode: 0 };
} }));
vi.mock('../../../packages/cli/src/host/execute.ts', () => ({ runHostCli: vi.fn() }));
vi.mock('../../../packages/cli/src/provider-auth.ts', () => ({ runProviderCli: vi.fn() }));
vi.mock('../../../packages/cli/src/debug.ts', () => ({ runDebugCli: vi.fn() }));
vi.mock('../../../packages/cli/src/managed-workflow.ts', () => ({ isManagedWorkflow: () => false, runManagedWorkflow: vi.fn() }));
const savedArgv = process.argv, savedExitCode = process.exitCode;
afterEach(() => { process.argv = savedArgv; process.exitCode = savedExitCode; vi.restoreAllMocks(); });
it('keeps JSON receipts separate from CLI diagnostic events and closes the logger', async () => {
  const stdout: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(((text: string | Uint8Array) => { stdout.push(String(text)); return true; }) as typeof process.stdout.write);
  process.argv = ['node', 'shiploop', 'config'];
  await import('../../../packages/cli/src/bin.ts');
  await vi.waitFor(() => expect(capture.closed).toBe(1));
  expect(JSON.parse(stdout.join(''))).toEqual({ receipt: 'ok' });
  expect(capture.records).toEqual(['cli.started', 'cli.finished']);
});
