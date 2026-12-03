import { PassThrough, Readable } from 'node:stream';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { createExecaCommandBackend } from '../../../../packages/core/src/adapters/process/execa-command-backend.ts';
import { readCommandPipeChunk } from '../../../../packages/core/src/adapters/process/command-process.ts';
import { createBaselineEvidenceCollector } from '../../../../packages/core/src/application/baseline-evidence.ts';
import { createTempSandbox } from '../../../helpers/temp-sandbox.ts';
import { openSqliteStorageSession } from '../../../../packages/core/src/adapters/sqlite/session.ts';
import { migrateSqliteStorage } from '../../../../packages/core/src/adapters/sqlite/migrator.ts';
import { createSqliteArtifactStore } from '../../../../packages/core/src/adapters/sqlite/artifact-store.ts';
import { createArtifactFileStore } from '../../../../packages/core/src/adapters/fs/artifact-files.ts';
import type { CommandProcessHandle, CommandProcessOutput, CommandProcessRequest } from '../../../../packages/core/src/ports/command-process.ts';

const operationId = '11111111-1111-4111-8111-111111111111';
const secret = 'synthetic-secret-123';
const codeIdentity = { headCommit: 'a'.repeat(40), workingTreeDigest: 'b'.repeat(64), hasUncommittedChanges: false };
const input = { argv: ['tool', 'a b'], cwd: '/tmp', environment: { SAFE: 'yes' } };

function subprocess(outcome: unknown, reject = false) {
  const child = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() };
  return Object.assign(reject ? Promise.reject(outcome) : Promise.resolve(outcome), child);
}

function request(cwd: string, script: string, overrides: Partial<CommandProcessRequest> = {}): CommandProcessRequest {
  return { argv: [process.execPath, '-e', script], cwd, environment: {}, timeoutMs: 10_000,
    maxInputBytes: 65_536, maxOutputBytes: 8_388_608, ...overrides };
}

it('接入 Execa 的字节流并关闭结果缓冲，错误投影不携带原始诊断', async () => {
  const child = subprocess({ code: 'ENOENT', command: `tool --token=${secret}`, escapedCommand: `tool --token=${secret}`,
    env: { TOKEN: secret }, stdout: secret, stderr: secret }, true);
  const invoke = vi.fn<Awaited<ReturnType<NonNullable<Parameters<typeof createExecaCommandBackend>[0]>>>>(() => child);
  const done = vi.fn();
  const streams = createExecaCommandBackend(async () => invoke)(input, done);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
  expect(invoke.mock.calls[0]?.[2]).toMatchObject({ buffer: false, stdout: 'pipe', stderr: 'pipe', extendEnv: false, shell: false });
  child.stdout.write(Buffer.from([0, 255, 1]));
  child.stdout.end();
  child.stderr.write(Buffer.from('多字节')); child.stderr.end();
  await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
  expect(done).toHaveBeenCalledWith({ exitCode: null, signal: null, reason: 'missing_command' });
  expect(JSON.stringify(done.mock.calls)).not.toContain(secret);
  expect((await streams.stdout.read())?.equals(Buffer.from([0, 255, 1]))).toBe(true);
  expect((await streams.stderr.read())?.toString()).toBe('多字节');
});

it('从内存管道按 65536 字节上限排空，恰好达到上限不溢出并分别计数越界字节', async () => {
  const limit = 65_536;
  const stream = new PassThrough();
  stream.write(Buffer.alloc(limit, 0x61));
  stream.end(Buffer.from([0x62]));
  await new Promise<void>(resolve => setImmediate(resolve));
  let retained = 0;
  let dropped = 0;
  for (;;) {
    const chunk = readCommandPipeChunk(stream, limit - retained + 1);
    if (chunk === null) break;
    const keep = Math.min(chunk.length, limit - retained);
    retained += keep;
    dropped += chunk.length - keep;
  }
  expect(retained).toBe(limit);
  expect(dropped).toBe(1);
  expect(readCommandPipeChunk(Readable.from([]), limit)).toBeNull();
});

it('应用层按字节分块脱敏并投影失败诊断，保留证据时间与计数', async () => {
  const box = createTempSandbox('shiploop-t003-evidence-');
  const session = openSqliteStorageSession({ path: join(box.path, 'state.db') });
  try {
    await migrateSqliteStorage(session);
    session.database.exec("INSERT INTO projects(id,created_at,updated_at,display_name,status,labels) VALUES('p',0,0,'p','active','[]')");
    const artifacts = createSqliteArtifactStore(session);
    const files = createArtifactFileStore({ dataRoot: box.path });
    const parts: CommandProcessOutput[] = [];
    for (const byte of Buffer.from(`前${secret}后`)) parts.push({ stream: 'stdout', bytes: Uint8Array.of(byte) });
    const handle: CommandProcessHandle = {
      identity: { launchId: operationId, pid: 1, processGroupId: 1, startTime: 'test' }, output: (async function* () { yield* parts; })(),
      result: Promise.reject(new Error(`command=${secret} escapedCommand=${secret} stdout=${secret} stderr=${secret}`)),
      stopped: Promise.resolve({ confirmed: true }), query: () => ({ identity: handle.identity, state: 'stopped', bufferedOutputBytes: 0 }),
      cancel: async () => ({ accepted: true }),
    };
    const requestInput = request(box.path, 'echo', { environment: { TOKEN: secret } });
    const evidence = await createBaselineEvidenceCollector({ artifacts, files }).collect({
      projectId: 'p', operationId, checkKey: 't003', request: requestInput, handle,
      environmentRef: 'approved-environment', codeIdentity, protectedValues: [secret],
    });
    expect(evidence.integrity.observedBytes.stdout).toBe(Buffer.byteLength(`前${secret}后`));
    expect(evidence.integrity.gaps).toContain('stop_unconfirmed');
    expect(evidence.endedAtUtcMs).toBeGreaterThanOrEqual(evidence.startedAtUtcMs);
    expect(JSON.stringify(evidence)).not.toContain(secret);
    expect(readFileSync(join(box.path, 'projects/p/artifacts', evidence.output!.artifactId, 'content'), 'utf8')).not.toContain(secret);
  } finally { session.close(); box.cleanup(); }
});
