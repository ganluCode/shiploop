/**
 * F-009 private macOS supervisor entry, not a library import.
 * Starts in its own session/group. Receives NO project script before Core commit.
 * IPC loss fails closed before release and stops the controlled group afterwards.
 * A process deliberately creating a new session/group can escape: trusted projects only.
 */
import { execFile } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { commandSpawnReason, resolveCommandBackend } from './command-execution-backend.js';
import type { CommandExecutionBackend, CommandExecutionOutcome } from './command-execution-backend.js';

/** Internal host seam: production passes process; unit tests pass a controlled IPC host. */
export function runCommandSupervisor(process: Pick<NodeJS.Process,
  'argv' | 'platform' | 'send' | 'exit' | 'connected' | 'disconnect' | 'exitCode' | 'pid' | 'kill'> & {
    on(event: 'message' | 'disconnect' | 'SIGTERM' | 'SIGINT', listener: (message: unknown) => void): unknown;
    readonly stdin: Readable; readonly stdout: Writable; readonly stderr: Writable;
  },
  resolveBackend: (name: unknown) => CommandExecutionBackend | undefined = resolveCommandBackend): void {

  const launchId = process.argv[2];
  if (process.platform !== 'darwin' || !process.send || !/^[0-9a-f-]{36}$/.test(launchId ?? '')) {
    process.exit(1);
  }
  let released = false;
  let stopping = false;
  let completed = false;
  let finishing = false;
  let probing = false;
  let outcome: CommandExecutionOutcome | undefined;
  let poll: NodeJS.Timeout | undefined;
  let escalation: NodeJS.Timeout | undefined;
  let pendingExecaInput: Writable | undefined;
  let pendingExecaStop: (() => void) | undefined;

  function send(message: object): void {
    if (process.connected) process.send?.({ ...message, launchId }, (error) => { if (error) stop(); });
  }
  function stop(): void {
    if (stopping || finishing) return;
    stopping = true;
    clearTimeout(handshake);
    if (!released) {
      process.disconnect?.();
      process.exitCode = 1;
      return;
    }
    try { pendingExecaStop?.(); } catch { /* Group escalation remains authoritative. */ }
    pendingExecaInput?.destroy();
    // SIGTERM handler below keeps the supervisor alive while command children stop.
    try { process.kill(-process.pid, 'SIGTERM'); } catch { /* Host independently verifies absence. */ }
    escalation = setTimeout(() => {
      try { process.kill(-process.pid, 'SIGKILL'); } catch { process.exitCode = 1; }
    }, 5_000);
    if (completed) void checkGroup();
  }
  function checkGroup(): void {
    if (!completed || finishing || probing) return;
    clearTimeout(poll);
    probing = true;
    // ps is a trusted short-lived helper, not a workload descendant. Exclude this probe PID.
    const probe = execFile('/bin/ps', ['-axo', 'pid=,pgid='], {
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', __CF_USER_TEXT_ENCODING: '0x0:0:0' }, timeout: 1_000, maxBuffer: 1_048_576,
    }, (error, stdout) => {
      probing = false;
      if (finishing) return;
      if (error) { stop(); return; } // Never infer stopped from a failed probe.
      const others = stdout.trim().split('\n').some((line) => {
        const [pid, group] = line.trim().split(/\s+/).map(Number);
        return group === process.pid && pid !== process.pid && pid !== probe.pid;
      });
      if (others) {
        poll = setTimeout(checkGroup, 50);
        return;
      }
      clearTimeout(escalation);
      clearTimeout(poll);
      finishing = true;
      send({ type: 'result', ...outcome });
      // Do not process.exit(): allow pipe buffers and the IPC result to flush.
      if (process.connected) process.disconnect();
      process.exitCode = 0;
    });
  }
  const handshake = setTimeout(stop, 5_000);
  process.on('disconnect', stop);
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  process.on('message', (message: unknown) => {
    if (!message || typeof message !== 'object') return stop();
    const m = message as Record<string, unknown>;
    if (m.launchId !== launchId) return stop();
    if (m.type === 'cancel') return stop();
    if (m.type !== 'release' || released || stopping) return stop();
    // This is a private IPC channel owned by the adapter, not a public JSON endpoint.
    if (!Array.isArray(m.argv) || m.argv.length === 0 || typeof m.cwd !== 'string'
        || !m.environment || typeof m.environment !== 'object') return stop();
    const backend = resolveBackend(m.backend);
    if (!backend) return stop();
    released = true;
    clearTimeout(handshake);
    try {
      const child = backend({ argv: [...m.argv] as string[], cwd: m.cwd,
        environment: { ...m.environment } as Record<string, string> }, (result) => {
        if (completed) return;
        outcome = result;
        completed = true;
        void checkGroup();
      });
      if (m.backend === 'execa') {
        pendingExecaInput = child.stdin;
        pendingExecaStop = child.stop;
      }
      child.stdout.pipe(process.stdout);
      child.stderr.pipe(process.stderr);
      process.stdin.pipe(child.stdin);
      child.stdin.on('error', () => { /* EPIPE is normal when a command does not read stdin. */ });
    } catch (error) {
      outcome = { exitCode: null, signal: null, reason: commandSpawnReason(error) };
      completed = true;
      void checkGroup();
    }
  });
  send({ type: 'ready', pid: process.pid, processGroupId: process.pid });

}
