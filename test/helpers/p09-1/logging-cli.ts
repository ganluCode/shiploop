/** A real CLI process (production executable, no shell, with bounded output). */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { ProcessExitResult } from '../host/managed-child.ts';
export interface CliObservation { args: readonly string[]; stdout: string; stderr: string; pid: number; exit: ProcessExitResult;
  exitObserved: boolean; timedOut: boolean; outputOverflow: boolean }
const REGISTER = fileURLToPath(new URL('../node-ts-loader/register.mjs', import.meta.url));
const CLI = fileURLToPath(new URL('../../../packages/cli/src/bin.ts', import.meta.url));

export function startLoggingCli(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number) {
  const child = spawn(process.execPath, ['--import', REGISTER, CLI, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '', overflow = false, timedOut = false, exitObserved = false;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  child.once('exit', () => { exitObserved = true; });
  const append = (text: string, chunk: Buffer) => {
    const result = text + chunk.toString();
    if (Buffer.byteLength(result) > 1024 * 1024) { overflow = true; child.kill('SIGTERM'); }
    return result.slice(-1024 * 1024);
  };
  child.stdout.on('data', (chunk: Buffer) => { stdout = append(stdout, chunk); });
  child.stderr.on('data', (chunk: Buffer) => { stderr = append(stderr, chunk); });
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, timeoutMs);
  const killTimer = setTimeout(() => { child.kill('SIGKILL'); }, timeoutMs + 2000);
  const exited = new Promise<CliObservation>((resolve, reject) => {
    const terminalTimer = setTimeout(() => reject(new Error('cli_exit_unconfirmed')), timeoutMs + 4000);
    child.once('error', error => { clearTimeout(timer); clearTimeout(killTimer); clearTimeout(stopTimer); clearTimeout(terminalTimer); reject(error); });
    child.once('close', (code, signal) => {
      clearTimeout(timer); clearTimeout(killTimer); clearTimeout(stopTimer); clearTimeout(terminalTimer);
      resolve({ args, stdout, stderr, pid: child.pid!, exitObserved, timedOut, outputOverflow: overflow,
        exit: { code, signal, escalated: timedOut || overflow ? ['SIGTERM'] : [] } });
    });
  });
  // Cleanup always observes this same promise; it never infers exit from output.
  void exited.catch(() => {});
  return { pid: child.pid, exited, async stop() {
    if (!exitObserved) {
      child.kill('SIGTERM');
      stopTimer ??= setTimeout(() => child.kill('SIGKILL'), 2000);
    }
    let stopDeadline: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([exited, new Promise<never>((_resolve, reject) => {
        stopDeadline = setTimeout(() => reject(new Error('cli_exit_unconfirmed')), 4000);
      })]);
    } finally { clearTimeout(stopDeadline); }
  } };
}
