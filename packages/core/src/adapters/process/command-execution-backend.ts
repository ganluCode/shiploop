/** Private adapter boundary. Backend children remain in the supervisor's process group. */
import { execaCommandBackend } from './execa-command-backend.js';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { CommandProcessReason } from '../../ports/command-process.js';

export interface CommandExecutionInput {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
}
export interface CommandExecutionOutcome {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly reason: Extract<CommandProcessReason, 'missing_command' | 'permission_denied' | 'spawn_failed'> | null;
}
export type CommandExecutionChild = Pick<ChildProcessWithoutNullStreams, 'stdin' | 'stdout' | 'stderr'> & {
  /** Cooperative backend cancellation; group escalation remains authoritative. */
  readonly stop?: () => void;
};
export type CommandExecutionBackend = (input: CommandExecutionInput,
  complete: (outcome: CommandExecutionOutcome) => void) => CommandExecutionChild;

/** Project errors are never copied into diagnostics. */
export function commandSpawnReason(error: unknown): NonNullable<CommandExecutionOutcome['reason']> {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return code === 'ENOENT' ? 'missing_command'
    : code === 'EACCES' || code === 'EPERM' ? 'permission_denied' : 'spawn_failed';
}

export const nativeCommandBackend: CommandExecutionBackend = (input, complete) => {
  const child = spawn(input.argv[0]!, input.argv.slice(1), {
    cwd: input.cwd, env: input.environment, shell: false,
    detached: false, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let reason: CommandExecutionOutcome['reason'] = null;
  let completed = false;
  child.on('error', (error) => { reason = commandSpawnReason(error); });
  const finish = (exitCode: number | null, signal: string | null) => {
    if (completed) return;
    completed = true;
    complete({ exitCode: reason ? null : exitCode, signal, reason });
  };
  child.on('exit', finish);
  child.on('close', finish);
  return child;
};

/** Static registry only. No package names, module paths or project-provided factories. */
export function resolveCommandBackend(name: unknown): CommandExecutionBackend | undefined {
  return name === 'native' ? nativeCommandBackend : name === 'execa' ? execaCommandBackend : undefined;
}
