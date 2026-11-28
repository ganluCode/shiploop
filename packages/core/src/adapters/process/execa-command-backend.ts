import { PassThrough } from 'node:stream';
import type { Readable, Writable } from 'node:stream';
import type { CommandExecutionBackend, CommandExecutionOutcome } from './command-execution-backend.js';
import { commandSpawnReason } from './command-execution-backend.js';

type ExecaOptions = { cwd: string; env: Readonly<Record<string, string>>; extendEnv: false; shell: false;
  preferLocal: false; detached: false; cleanup: false; buffer: false; stripFinalNewline: false;
  stdin: 'pipe'; stdout: 'pipe'; stderr: 'pipe' };
type ExecaChild = PromiseLike<unknown> & { stdin: Writable; stdout: Readable; stderr: Readable };
type ExecaRunner = (file: string, args: readonly string[], options: ExecaOptions) => ExecaChild;

function normalize(value: unknown, rejected: boolean): CommandExecutionOutcome {
  const result = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const exitCode = typeof result.exitCode === 'number' ? result.exitCode : null;
  const signal = typeof result.signal === 'string' ? result.signal : null;
  const failed = rejected || result.failed === true;
  return { exitCode, signal, reason: failed && exitCode === null && signal === null ? commandSpawnReason(value) : null };
}

/** Execa 9.6.0 is ESM and supports Node ^18.19.0 || >=20.5.0, including Core's 22/24/26. */
export function createExecaCommandBackend(load: () => Promise<ExecaRunner> = async () => (await import('execa')).execa): CommandExecutionBackend {
  return (input, complete) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    void (async () => {
      try {
        const run = await load();
        if (stdin.destroyed) throw new Error('backend_stopped');
        const child = run(input.argv[0]!, input.argv.slice(1), {
          cwd: input.cwd, env: input.environment, extendEnv: false, shell: false, preferLocal: false,
          detached: false, cleanup: false, buffer: false, stripFinalNewline: false,
          stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
        });
        stdin.pipe(child.stdin);
        child.stdin.on('error', () => {});
        child.stdout.pipe(stdout);
        child.stderr.pipe(stderr);
        try { complete(normalize(await child, false)); }
        catch (error) { complete(normalize(error, true)); }
      } catch (error) {
        stdin.destroy(); stdout.end(); stderr.end();
        complete({ exitCode: null, signal: null, reason: commandSpawnReason(error) });
      }
    })();
    return { stdin, stdout, stderr };
  };
}

export const execaCommandBackend = createExecaCommandBackend();
