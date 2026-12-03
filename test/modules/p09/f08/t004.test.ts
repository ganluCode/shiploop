import { describe, expect, it, vi } from 'vitest';
import * as host from '../../../../packages/host/src/runtime/index.ts';
import { createHarnessCommandController } from '../../../../packages/core/src/application/harness-commands.ts';
import type { RuntimeExecutionRequest } from '../../../../packages/core/src/ports/runtime-execution.ts';

const digest = 'a'.repeat(64);
const request = { invocationId: 'inv', workAccess: { policyDigest: digest } } as RuntimeExecutionRequest;
const command = { invocationId: 'inv', commandId: '1', tool: 'execute_command', cwd: '/work', executable: '/bin/echo', argv: ['ok'] };
function fixture(kind: 'codex' | 'claude') {
  const controller = createHarnessCommandController({ request, cwd: '/work', policy: { policyDigest: digest, rules: [{ executable: '/bin/echo', executableIdentity: 'id', argv: ['ok'], approval: false }], protectedRoots: ['/core'] }, beforeTool: async () => ({ cwd: '/work', prompt: '', inputManifest: '', environment: {}, toolEnvironment: {} }), inspectExecutable: async () => ({ path: '/bin/echo', identity: 'id' }), inspectPaths: async () => [], timeoutMs: 100 });
  return { kind, request, cwd: '/work', controller, capabilities: { versionVerified: true, sandbox: true, commandInterception: true, trustedHook: true, allowedCommands: true }, allowedCommands: [{ executable: '/bin/echo', argv: ['ok'] }] } as const;
}
describe.each(['codex', 'claude'] as const)('native security contract %s', kind => {
  it('requires Core approval and rejects invalid commands', async () => {
    const f = fixture(kind); const projection = host.createNativeSecurityProjection(f);
    projection.verify(projection.configuration, { hookLoaded: true });
    const run = vi.fn(async () => 'ok');
    await expect(projection.execute(command, run)).resolves.toBe('ok');
    await expect(projection.execute({ ...command, commandId: '2', argv: ['bad'] }, run)).rejects.toMatchObject({ kind: 'permission' });
    expect(run).toHaveBeenCalledTimes(1);
  });
  it('blocks execution before verification, after drift, and outside native restrictions', async () => {
    const f = fixture(kind); const p = host.createNativeSecurityProjection({ ...f, allowedCommands: [] });
    const run = vi.fn(async () => 'ok');
    await expect(p.execute(command, run)).rejects.toMatchObject({ kind: 'permission' });
    p.verify(p.configuration, { hookLoaded: true });
    await expect(p.execute(command, run)).rejects.toMatchObject({ kind: 'permission' });
    expect(() => p.verify({ ...p.configuration, policyDigest: 'b'.repeat(64) }, { hookLoaded: true })).toThrow();
    await expect(p.execute({ ...command, commandId: 'next' }, run)).rejects.toMatchObject({ kind: 'permission' });
    expect(run).not.toHaveBeenCalled();
  });
  it.each(['error', 'timeout', 'cancel'] as const)('denies on Core decision %s', async mode => {
    const abort = new AbortController();
    const controller = createHarnessCommandController({ request, cwd: '/work', policy: { policyDigest: digest, rules: [{ executable: '/bin/echo', executableIdentity: 'id', argv: ['ok'], approval: true }], protectedRoots: [] }, beforeTool: async () => ({ cwd: '/work', prompt: '', inputManifest: '', environment: {}, toolEnvironment: {} }), inspectExecutable: async () => ({ path: '/bin/echo', identity: 'id' }), inspectPaths: async () => [], timeoutMs: 20, signal: abort.signal, approve: async () => { if (mode === 'error') throw Error('secret'); if (mode === 'cancel') abort.abort(); return new Promise<boolean>(() => {}); } });
    const p = host.createNativeSecurityProjection({ ...fixture(kind), controller }); p.verify(p.configuration, { hookLoaded: true });
    const run = vi.fn(async () => 'ok');
    await expect(p.execute(command, run)).rejects.toMatchObject({ kind: 'permission' });
    expect(run).not.toHaveBeenCalled();
  });
  it('fails closed on capability gaps, drift and hook failure', () => {
    const f = fixture(kind);
    expect(() => host.createNativeSecurityProjection({ ...f, capabilities: { ...f.capabilities, commandInterception: false } })).toThrow();
    expect(() => host.createNativeSecurityProjection({ ...f, capabilities: { ...f.capabilities, versionVerified: false } })).toThrow();
    const p = host.createNativeSecurityProjection(f);
    expect(() => p.verify({ ...p.configuration, cwd: '/other' }, { hookLoaded: true })).toThrow();
    expect(() => p.verify(p.configuration, { hookLoaded: false })).toThrow();
  });
});
